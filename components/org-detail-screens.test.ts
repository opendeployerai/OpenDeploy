// Component tests for the screens that show an Org_Detail's Read_Time and
// Refresh control (org-metadata-cache task 9.7: R3.1 to R3.5, R3.7 to R3.9, R7.4).
//
// There is no DOM test environment in this repo, so each screen is rendered to
// HTML in Node with its data already in the SWR cache (loading, ready,
// ready-with-warning, and error), as in org-detail-status.test.ts. Clicks
// cannot be simulated; instead the real OrgDetailStatus is wrapped to record
// the `onRefresh` each screen passes it, the test calls that handler as a
// click would, and checks the request the screen sends to a stubbed `fetch`
// and the data it puts in the SWR cache.
import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvironmentWithStatus, OrgsWithStatus, OrgWithStatus } from '@/lib/environments/registry'
import { ApiRequestError } from '@/lib/environments/settings-view'
import type { ChangeListingResponse } from '@/lib/changes/selection-view'
import { defaultRunOptions } from '@/lib/data-migration/plan'
import { describeEndpoint, newPlanObject, offeredObjectsEndpoint, type FieldSelectionView } from '@/lib/data-migration/plan-editor-view'
import type { MigrationPlan } from '@/lib/data-migration/types'
import type { DetailMeta } from '@/lib/org-details/detail-meta'
import type { DetailView } from '@/lib/org-details/view-state'
import { creationGate, quotaView } from '@/lib/orgs/dev-hub'
import { sandboxesEndpoint, type SandboxListJson } from '@/lib/orgs/sandbox-view'
import { DEV_HUB_ENDPOINT, ORGS_ENDPOINT } from '@/lib/orgs/screen-view'
import { AssistantPanelProvider } from './assistant-panel'
import { ChangeSelectionScreen } from './change-selection-screen'
import { PlanEditor } from './data-migration/plan-editor'
import { ObjectCard } from './data-migration/plan-editor/object-card'
import { EnvironmentSettingsScreen } from './environment-settings-screen'
import { NewDeploymentDialog } from './new-deployment-dialog'
import { SandboxesSection } from './orgs/sandboxes-section'
import { ScratchOrgsSection } from './orgs/scratch-orgs-section'
import type { DevHubViewJson } from './orgs/use-orgs-data'
import { PipelineBoard } from './pipeline-board'

type StatusProps = { view: DetailView; onRefresh: () => void; label: string }

const statusProps = vi.hoisted(() => [] as StatusProps[])

// Records the props of every OrgDetailStatus rendered, and renders the real component.
vi.mock('@/components/org-detail-status', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/org-detail-status')>()
  const react = await import('react')
  return {
    OrgDetailStatus: (props: StatusProps) => {
      statusProps.push(props)
      return react.createElement(actual.OrgDetailStatus, props)
    },
  }
})

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))

// Dialog portals render nothing on the server; render the content inline so the
// new-deployment dialog's body can be checked (as in tracking-history.test.ts).
vi.mock('@/components/ui/dialog', async () => {
  const react = await import('react')
  const h = react.createElement
  type Props = { children?: ReactNode }
  const pass = ({ children }: Props) => h(react.Fragment, null, children)
  return {
    Dialog: pass,
    DialogTrigger: ({ children }: Props) => h('button', { type: 'button' }, children),
    DialogContent: ({ children }: Props) => h('div', { role: 'dialog' }, children),
    DialogHeader: pass,
    DialogFooter: pass,
    DialogTitle: ({ children }: Props) => h('h2', null, children),
    DialogDescription: ({ children }: Props) => h('p', null, children),
    DialogClose: ({ children }: Props) => h('button', { type: 'button' }, children),
  }
})

/* --------------------------------------------------------------- helpers */

const NOW = Date.parse('2025-06-01T12:00:00.000Z')
const READ_AT = '2025-06-01T11:57:00.000Z'
const FRESH_AT = '2025-06-01T12:00:00.000Z'
const meta = (over: Partial<DetailMeta> = {}): DetailMeta => ({ readAt: READ_AT, stale: false, refreshing: false, ...over })
const failedMeta = (message: string): DetailMeta => meta({ stale: true, refreshError: { kind: 'timeout', message } })

type Entry = { data?: unknown; error?: unknown }
type Cache = Map<string, Record<string, unknown>>

let cache: Cache
let fetchMock: ReturnType<typeof vi.fn>
let responses: Map<string, unknown>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  statusProps.length = 0
  responses = new Map()
  fetchMock = vi.fn(async (url: string) => {
    if (!responses.has(url)) return new Response(JSON.stringify({ error: `Unexpected request ${url}` }), { status: 500 })
    return new Response(JSON.stringify(responses.get(url)), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Renders with each key's data or error already in the SWR cache; a key left out is still loading. */
function render(element: ReactElement, entries: Record<string, Entry>): string {
  cache = new Map(
    Object.entries(entries).map(([key, entry]) => [key, { isLoading: false, isValidating: false, ...entry }]),
  )
  return renderToStaticMarkup(createElement(SWRConfig, { value: { provider: () => cache } }, element))
}

/** The `onRefresh` the screen last passed to the OrgDetailStatus labelled `label`. */
function refreshHandler(label: string): () => unknown {
  const found = statusProps.findLast((props) => props.label === label)
  if (!found) throw new Error(`No OrgDetailStatus labelled "${label}"`)
  return found.onRefresh
}

/** Calls the Refresh handler as a click would, answering `url` with `body`. */
async function pressRefresh(label: string, url: string, body: unknown): Promise<void> {
  responses.set(url, body)
  await refreshHandler(label)()
  await vi.waitFor(() => expect(requested()).toContain(url))
}

const requested = () => fetchMock.mock.calls.map((call) => call[0] as string)

/** Waits until the cached data at `key` matches `expected`. */
async function cachedData(key: string, expected: unknown): Promise<void> {
  await vi.waitFor(() => expect(cache.get(key)?.data).toMatchObject(expected as object))
}

/**
 * Refresh tests run after every state test. SWR keeps the first value it
 * writes for a key in a module-level map and serves it as the server snapshot
 * from then on, so once a Refresh has written a key, later static renders of
 * that key in this file would show that value instead of the test's cache.
 * Each screen declares its Refresh test next to its state tests; they run in
 * the "Refresh controls" block at the end of the file.
 */
const refreshCases: { name: string; run: () => Promise<void> }[] = []
function refreshCase(name: string, run: () => Promise<void>) {
  refreshCases.push({ name, run })
}

function expectReady(html: string, label: string) {
  expect(html).toContain('Read 3 minutes ago')
  expect(html).toContain(`aria-label="Refresh ${label}"`)
  expect(html).not.toContain('Could not refresh')
}

/* ------------------------------------------------------------- fixtures */

const environment = (id: string, label: string, position: number): EnvironmentWithStatus => ({
  id,
  username: `${id}@acme.com`,
  alias: id,
  label,
  orgType: 'sandbox',
  instanceUrl: null,
  position,
  mode: 'cli',
  createdAt: '2025-01-01T00:00:00.000Z',
  removedAt: null,
  availability: { available: true },
})

const environments = [environment('dev', 'Dev', 0), environment('uat', 'UAT', 1)]

const org = (over: Partial<OrgWithStatus> = {}): OrgWithStatus => ({
  username: 'prod@acme.com',
  alias: 'prod',
  instanceUrl: 'https://acme.my.salesforce.com',
  orgType: 'production',
  connectedStatus: 'Connected',
  isDevHub: true,
  isExpired: false,
  expirationDate: null,
  environment: null,
  ...over,
})

const INSTALL_URL = 'https://developer.salesforce.com/tools/salesforcecli'
const cliNotInstalled = () =>
  new ApiRequestError('The Salesforce CLI (sf) is not installed.', 503, 'cli_not_installed', INSTALL_URL)

function expectCliError(html: string) {
  expect(html).toContain('Salesforce CLI not found')
  expect(html).toContain('The Salesforce CLI (sf) is not installed.')
  expect(html).toContain(`href="${INSTALL_URL}"`)
  expect(html).toContain('Install the Salesforce CLI')
}

/* --------------------------------------------------------------- Dashboard */

describe('Dashboard pipeline board (R3.3, R7.4)', () => {
  const KEY = '/api/environments'
  const board = (entry?: Entry) => render(createElement(PipelineBoard, { deployments: [] }), entry ? { [KEY]: entry } : {})

  it('shows a loading message and no Refresh control before the first response', () => {
    const html = board()
    expect(html).toContain('Loading environments…')
    expect(html).not.toContain('aria-label="Refresh environments"')
  })

  it('shows the environments with the Org_List Read_Time and Refresh', () => {
    const html = board({ data: { environments, detail: meta() } })
    expect(html).toContain('Dev')
    expect(html).toContain('UAT')
    expectReady(html, 'environments')
  })

  it('keeps the environments and warns when the Org_List could not be read (R3.8)', () => {
    const html = board({ data: { environments, detail: failedMeta('sf org list timed out') } })
    expect(html).toContain('UAT')
    expect(html).toContain('Could not refresh: sf org list timed out')
  })

  it('shows the error with Retry when nothing could be loaded (R7.3)', () => {
    const html = board({ error: new Error('Salesforce CLI is not installed.') })
    expect(html).toContain('Salesforce CLI is not installed.')
    expect(html).toContain('aria-label="Retry loading environments"')
    expect(html).not.toContain('Loading environments…')
  })

  refreshCase('pipeline board: Refresh requests the environments with ?refresh=1 and caches the result', async () => {
    board({ data: { environments, detail: meta() } })
    const fresh = { environments: environments.slice(0, 1), detail: meta({ readAt: FRESH_AT }) }
    await pressRefresh('environments', `${KEY}?refresh=1`, fresh)
    await cachedData(KEY, fresh)
  })
})

describe('New deployment dialog (R3.3, R7.4)', () => {
  const KEY = '/api/environments'
  const dialog = (entry?: Entry) => render(createElement(NewDeploymentDialog), entry ? { [KEY]: entry } : {})

  it('shows a loading message before the first response', () => {
    const html = dialog()
    expect(html).toContain('Loading environments…')
    expect(html).not.toContain('aria-label="Refresh environments"')
  })

  it('offers the environments with the Org_List Read_Time and Refresh', () => {
    const html = dialog({ data: { environments, detail: meta() } })
    expect(html).toContain('Deployment name')
    expectReady(html, 'environments')
  })

  it('keeps the environments and warns when the Org_List could not be read', () => {
    const html = dialog({ data: { environments, detail: failedMeta('The Salesforce CLI is busy.') } })
    expect(html).toContain('Deployment name')
    expect(html).toContain('Could not refresh: The Salesforce CLI is busy.')
  })

  it('shows the error with Retry and no loading message when nothing could be loaded', () => {
    const html = dialog({ error: new Error('Could not load environments.') })
    expect(html).toContain('Could not load environments.')
    expect(html).toContain('aria-label="Retry loading environments"')
    expect(html).not.toContain('Loading environments…')
  })

  refreshCase('new deployment dialog: Refresh requests the environments with ?refresh=1', async () => {
    dialog({ data: { environments, detail: meta() } })
    const fresh = { environments, detail: meta({ readAt: FRESH_AT }) }
    await pressRefresh('environments', `${KEY}?refresh=1`, fresh)
    await cachedData(KEY, fresh)
  })
})

describe('Environment settings (R3.3, R7.4)', () => {
  const orgs: OrgsWithStatus = { orgs: [org()], environments, fetchedAt: READ_AT, detail: meta() }
  const screen = (entry?: Entry) =>
    render(createElement(EnvironmentSettingsScreen), entry ? { [ORGS_ENDPOINT]: entry } : {})

  it('shows a loading message before the first response', () => {
    const html = screen()
    expect(html).toContain('Loading environments…')
    expect(html).not.toContain('aria-label="Refresh org list"')
  })

  it('shows the orgs with the Org_List Read_Time and Refresh', () => {
    const html = screen({ data: orgs })
    expect(html).toContain('prod@acme.com')
    expectReady(html, 'org list')
  })

  it('keeps the orgs and warns when the Org_List could not be read', () => {
    const html = screen({ data: { ...orgs, detail: failedMeta('sf org list timed out') } })
    expect(html).toContain('prod@acme.com')
    expect(html).toContain('Could not refresh: sf org list timed out')
  })

  it('shows the error with Retry when nothing could be loaded (R7.3)', () => {
    const html = screen({ error: new Error('Salesforce CLI is not installed.') })
    expect(html).toContain('Salesforce CLI is not installed.')
    expect(html).toContain('aria-label="Retry loading org list"')
    expect(html).not.toContain('aria-label="Refresh org list"')
  })

  refreshCase('environment settings: Refresh requests the org list with ?refresh=1', async () => {
    screen({ data: orgs })
    const fresh = { ...orgs, orgs: [], detail: meta({ readAt: FRESH_AT }) }
    await pressRefresh('org list', `${ORGS_ENDPOINT}?refresh=1`, fresh)
    await cachedData(ORGS_ENDPOINT, { orgs: [], detail: { readAt: FRESH_AT } })
  })
})

/* -------------------------------------------------------- Change selection */

describe('Change selection (R3.4, R7.4)', () => {
  const DEPLOYMENT_KEY = '/api/deployments/d1'
  const KEY = '/api/environments/src/changes'
  const deployment = {
    id: 'd1',
    name: 'Release',
    status: 'draft',
    sourceEnvId: 'src',
    targetEnvId: 'tgt',
    sourceLabel: 'Dev',
    targetLabel: 'Prod',
    changes: [],
  }
  const listing = (detail: DetailMeta): ChangeListingResponse => ({
    tracking: true,
    changes: [
      { id: 'ApexClass:Helper', type: 'ApexClass', name: 'Helper', modifiedBy: 'Ada', lastModified: READ_AT, kind: 'changed' },
    ],
    fetchedAt: detail.readAt,
    windowDays: 30,
    detail,
  } as ChangeListingResponse)
  const screen = (entry?: Entry) =>
    render(
      createElement(AssistantPanelProvider, { assistantEnabled: false }, createElement(ChangeSelectionScreen, { deploymentId: 'd1' })),
      {
        [DEPLOYMENT_KEY]: { data: { deployment } },
        '/api/settings': { data: { settings: { showManagedComponents: false } } },
        ...(entry ? { [KEY]: entry } : {}),
      },
    )

  it('shows a loading message before the listing arrives', () => {
    const html = screen()
    expect(html).toContain('Loading changes…')
    expect(html).not.toContain('aria-label="Refresh changes"')
  })

  it('lists the changes with the Change_Listing Read_Time and Refresh', () => {
    const html = screen({ data: listing(meta()) })
    expect(html).toContain('value="ApexClass:Helper"')
    expectReady(html, 'changes')
  })

  it('keeps the listing and warns when the org could not be read', () => {
    const html = screen({ data: listing(failedMeta('The Salesforce CLI is busy.')) })
    expect(html).toContain('value="ApexClass:Helper"')
    expect(html).toContain('Could not refresh: The Salesforce CLI is busy.')
  })

  it('shows the error with Retry when no listing could be loaded (R7.3)', () => {
    const html = screen({ error: new Error('Could not load the changes.') })
    expect(html).toContain('aria-label="Retry loading changes"')
    expect(html).not.toContain('aria-label="Refresh changes"')
  })

  refreshCase('change selection: Refresh requests the listing with ?refresh=1', async () => {
    screen({ data: listing(meta()) })
    const fresh = listing(meta({ readAt: FRESH_AT }))
    await pressRefresh('changes', `${KEY}?refresh=1`, fresh)
    expect(requested()).toEqual([`${KEY}?refresh=1`])
    await cachedData(KEY, { detail: { readAt: FRESH_AT } })
  })
})

/* -------------------------------------------------------------- Orgs screen */

describe('Orgs screen: scratch org quota and list (R3.5, R7.4)', () => {
  const orgsData: OrgsWithStatus = { orgs: [org()], environments: [], fetchedAt: READ_AT, detail: meta() }
  const limits = { active: { max: 3, remaining: 2 }, daily: { max: 6, remaining: 5 } }
  const quota = (detail: DetailMeta): DevHubViewJson['quota'] =>
    ({ ok: true, value: { ...quotaView(limits), gate: creationGate(limits), readAt: detail.readAt, detail } }) as DevHubViewJson['quota']
  const scratchRow = {
    username: 'test-abc@example.com',
    recordId: '0Hx000000000001',
    orgId: '00D000000000001',
    edition: 'Developer',
    createdBy: 'dev@acme.com',
    createdDate: '2025-05-25T10:00:00.000Z',
    expirationDate: '2025-06-08',
    alias: 'feature',
    inDevHub: true,
    authorized: true,
    managed: true,
    environment: false,
    environmentId: null,
    expired: false,
  }
  const devHub = (over: Partial<DevHubViewJson> = {}): DevHubViewJson =>
    ({
      mode: 'cli',
      designation: { username: 'prod@acme.com', alias: 'prod', designatedAt: '2025-05-01T00:00:00.000Z', environmentId: null },
      availability: { available: true },
      reconnect: null,
      quota: quota(meta()),
      scratchOrgs: { ok: true, value: [scratchRow] },
      scratchOrgsDetail: meta(),
      ...over,
    }) as DevHubViewJson
  const section = (entry?: Entry) =>
    render(createElement(ScratchOrgsSection), {
      [ORGS_ENDPOINT]: { data: orgsData },
      ...(entry ? { [DEV_HUB_ENDPOINT]: entry } : {}),
    })

  it('shows a loading message before the Dev Hub view arrives', () => {
    const html = section()
    expect(html).toContain('Loading the Dev Hub…')
    expect(html).not.toContain('aria-label="Refresh scratch org quota"')
    expect(html).not.toContain('aria-label="Refresh scratch orgs"')
  })

  it('shows the quota and the scratch orgs, each with a Read_Time and Refresh', () => {
    const html = section({ data: devHub() })
    expect(html).toContain('Active scratch orgs')
    expect(html).toContain('test-abc@example.com')
    expectReady(html, 'scratch org quota')
    expect(html).toContain('aria-label="Refresh scratch orgs"')
  })

  it('keeps the quota and list and warns for each that could not be read (R3.8)', () => {
    const html = section({
      data: devHub({ quota: quota(failedMeta('Limits timed out')), scratchOrgsDetail: failedMeta('List timed out') }),
    })
    expect(html).toContain('Active scratch orgs')
    expect(html).toContain('test-abc@example.com')
    expect(html).toContain('Could not refresh: Limits timed out')
    expect(html).toContain('Could not refresh: List timed out')
  })

  it('shows each section that could not be read as an error with Retry (R7.3)', () => {
    const html = section({
      data: devHub({
        quota: { ok: false, error: { code: 'cli_error', error: 'Limits are not available' } } as DevHubViewJson['quota'],
        scratchOrgs: { ok: false, error: { code: 'cli_error', error: 'Could not query ScratchOrgInfo' } } as DevHubViewJson['scratchOrgs'],
        scratchOrgsDetail: undefined,
      }),
    })
    expect(html).toContain('Limits are not available')
    expect(html).toContain('aria-label="Retry loading scratch org quota"')
    expect(html).toContain('Could not query ScratchOrgInfo')
    expect(html).toContain('aria-label="Retry loading scratch orgs"')
  })

  it('shows the error with Retry when the Dev Hub view could not be loaded', () => {
    const html = section({ error: new Error('Could not load the Dev Hub.') })
    expect(html).toContain('aria-label="Retry loading the Dev Hub"')
  })

  refreshCase('scratch orgs: quota Refresh requests the quota route with ?refresh=1 and keeps the list', async () => {
    section({ data: devHub() })
    const freshQuota = { ...quotaView(limits), gate: creationGate(limits), readAt: FRESH_AT, detail: meta({ readAt: FRESH_AT }) }
    await pressRefresh('scratch org quota', '/api/orgs/dev-hub/quota?refresh=1', freshQuota)
    await cachedData(DEV_HUB_ENDPOINT, { quota: { ok: true, value: { readAt: FRESH_AT } }, scratchOrgsDetail: { readAt: READ_AT } })
  })

  refreshCase('scratch orgs: list Refresh requests the list route with ?refresh=1 and keeps the quota', async () => {
    section({ data: devHub() })
    const fresh = { devHub: 'prod@acme.com', scratchOrgs: [], detail: meta({ readAt: FRESH_AT }) }
    await pressRefresh('scratch orgs', '/api/orgs/scratch?refresh=1', fresh)
    await cachedData(DEV_HUB_ENDPOINT, {
      scratchOrgs: { ok: true, value: [] },
      scratchOrgsDetail: { readAt: FRESH_AT },
      quota: { ok: true, value: { readAt: READ_AT } },
    })
  })
})

describe('Orgs screen: sandboxes (R3.5, R7.4)', () => {
  const orgsData: OrgsWithStatus = { orgs: [org({ isDevHub: false })], environments: [], fetchedAt: READ_AT, detail: meta() }
  const KEY = sandboxesEndpoint('prod@acme.com')
  const list = (detail: DetailMeta): SandboxListJson => ({
    productionOrg: 'prod@acme.com',
    sandboxes: [
      {
        id: '0GQ000000000001',
        name: 'QA',
        licenseType: 'DEVELOPER',
        description: 'QA team',
        status: 'Completed',
        copyProgress: 100,
        processCreatedDate: '2025-01-01T00:00:00.000Z',
        statusKind: 'completed',
        username: 'admin@acme.com.qa',
        environmentId: null,
      },
    ],
    detail,
  })
  const section = (entry?: Entry) =>
    render(createElement(SandboxesSection), { [ORGS_ENDPOINT]: { data: orgsData }, ...(entry ? { [KEY]: entry } : {}) })

  it('shows a loading message before the Sandbox_List arrives', () => {
    expect(section()).toContain('Loading sandboxes')
  })

  it('lists the sandboxes with the Sandbox_List Read_Time and Refresh', () => {
    const html = section({ data: list(meta()) })
    expect(html).toContain('admin@acme.com.qa')
    expectReady(html, 'sandboxes')
  })

  it('keeps the sandboxes and warns when the list could not be read', () => {
    const html = section({ data: list(failedMeta('SandboxProcess query timed out')) })
    expect(html).toContain('admin@acme.com.qa')
    expect(html).toContain('Could not refresh: SandboxProcess query timed out')
  })

  it('shows the error with Retry when nothing could be loaded (R7.3)', () => {
    const html = section({ error: new Error('INSUFFICIENT_ACCESS') })
    expect(html).toContain('INSUFFICIENT_ACCESS')
    expect(html).toContain('aria-label="Retry loading sandboxes"')
    expect(html).not.toContain('aria-label="Refresh sandboxes"')
  })

  refreshCase('sandboxes: Refresh requests the list with ?refresh=1', async () => {
    section({ data: list(meta()) })
    const fresh = { ...list(meta({ readAt: FRESH_AT })), sandboxes: [] }
    await pressRefresh('sandboxes', `${KEY}&refresh=1`, fresh)
    await cachedData(KEY, { sandboxes: [], detail: { readAt: FRESH_AT } })
  })
})

/* -------------------------------------------------------- Data plan editor */

describe('Data plan editor object picker (R3.1, R7.4)', () => {
  const KEY = `${offeredObjectsEndpoint('p1')}&source=s&target=t`
  const plan: MigrationPlan = {
    id: 'p1',
    mode: 'sample',
    name: 'Seed',
    sourceEnvId: 's',
    targetEnvId: 't',
    objects: [],
    options: defaultRunOptions(),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const objects = [{ name: 'Account', label: 'Account' }]
  const editor = (entry?: Entry) =>
    render(createElement(PlanEditor, { plan, environments: null, locked: false, onSaved: () => {} }), entry ? { [KEY]: entry } : {})
  const label = 'objects of both orgs'

  it('says the objects are being read before the Object_Lists arrive', () => {
    const html = editor()
    expect(html).toContain('Reading objects from both orgs…')
    expect(html).not.toContain(`aria-label="Refresh ${label}"`)
  })

  it('offers the objects with the older Read_Time of the two orgs and Refresh', () => {
    const html = editor({ data: { objects, detail: meta() } })
    expect(html).toContain('<option value="Account">Account</option>')
    expectReady(html, label)
  })

  it('keeps the objects and warns when an Object_List could not be read', () => {
    const html = editor({ data: { objects, detail: failedMeta('describe global timed out') } })
    expect(html).toContain('<option value="Account">Account</option>')
    expect(html).toContain('Could not refresh: describe global timed out')
  })

  it('shows the CLI error title, install link, and Retry when nothing could be loaded (R7.3)', () => {
    const html = editor({ error: cliNotInstalled() })
    expectCliError(html)
    expect(html).toContain(`aria-label="Retry loading ${label}"`)
    expect(html).not.toContain(`aria-label="Refresh ${label}"`)
  })

  refreshCase('plan editor: object picker Refresh requests the object list with ?refresh=1', async () => {
    editor({ data: { objects, detail: meta() } })
    const fresh = { objects: [...objects, { name: 'Contact', label: 'Contact' }], detail: meta({ readAt: FRESH_AT }) }
    await pressRefresh(label, `${KEY}&refresh=1`, fresh)
    await cachedData(KEY, fresh)
  })
})

describe('Data plan editor object card (R3.2, R7.4)', () => {
  const KEY = describeEndpoint('s', 't', 'Contact')
  const label = 'fields of Contact'
  const view = (detail: DetailMeta): FieldSelectionView & { detail: DetailMeta } => ({
    object: 'Contact',
    fields: [],
    preselected: [],
    externalIdFields: [],
    defaultLookupRules: {},
    suggestedMasks: {},
    detail,
  })
  const card = (entry?: Entry) =>
    render(
      createElement(ObjectCard, {
        idPrefix: 'c',
        planObject: newPlanObject(view(meta())),
        filterInput: { condition: '', limit: '' },
        sourceEnvId: 's',
        targetEnvId: 't',
        planObjectNames: ['Contact'],
        disabled: false,
        error: null,
        autoCheckToken: null,
        onView: () => {},
        onChange: () => {},
        onFilterInput: () => {},
        onRemove: () => {},
      }),
      entry ? { [KEY]: entry } : {},
    )

  it('shows no Read_Time or Refresh while the describe loads', () => {
    const html = card()
    expect(html).toContain('Contact')
    expect(html).not.toContain(`aria-label="Refresh ${label}"`)
  })

  it('shows the describe Read_Time and Refresh', () => {
    expectReady(card({ data: view(meta()) }), label)
  })

  it('warns when a describe could not be read again', () => {
    expect(card({ data: view(failedMeta('describe Contact timed out')) })).toContain('Could not refresh: describe Contact timed out')
  })

  it('shows the CLI error title, install link, and Retry when the describe could not be loaded (R7.3)', () => {
    const html = card({ error: cliNotInstalled() })
    expectCliError(html)
    expect(html).toContain(`aria-label="Retry loading ${label}"`)
    expect(html).not.toContain(`aria-label="Refresh ${label}"`)
  })

  refreshCase('plan editor: object card Refresh re-reads the describe in both orgs with ?refresh=1', async () => {
    card({ data: view(meta()) })
    const fresh = view(meta({ readAt: FRESH_AT }))
    await pressRefresh(label, `${KEY}&refresh=1`, fresh)
    await cachedData(KEY, { detail: { readAt: FRESH_AT } })
  })
})

/* ------------------------------------------------------- Refresh controls */

describe('Refresh controls (R3.1 to R3.6)', () => {
  for (const { name, run } of refreshCases) it(name, run)
})
