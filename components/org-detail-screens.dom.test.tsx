// @vitest-environment jsdom
//
// Click tests for the Read_Time, Refresh, and Retry controls of the screens
// that show an Org_Detail (org-metadata-cache task 9.7: R3.6 to R3.9, R7.1 to
// R7.5). org-detail-screens.test.ts checks what each screen renders for a given
// cache state; this file renders the screens in a DOM, clicks their buttons,
// and answers each request from a stubbed `fetch` when the test chooses, so
// the in-flight states can be seen.
//
// Each test gets its own SWR cache (`provider: () => new Map()`), so a value
// written in one test never shows up in another.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useEffect, type ReactElement } from 'react'
import { SWRConfig, useSWRConfig, type ScopedMutator } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChangeListingResponse } from '@/lib/changes/selection-view'
import { defaultRunOptions } from '@/lib/data-migration/plan'
import { describeEndpoint, newPlanObject, offeredObjectsEndpoint, type FieldSelectionView } from '@/lib/data-migration/plan-editor-view'
import type { MigrationPlan } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus, OrgsWithStatus, OrgWithStatus } from '@/lib/environments/registry'
import type { DetailMeta } from '@/lib/org-details/detail-meta'
import type { DetailView } from '@/lib/org-details/view-state'
import { creationGate, quotaView } from '@/lib/orgs/dev-hub'
import { sandboxesEndpoint, type SandboxListJson } from '@/lib/orgs/sandbox-view'
import { DEV_HUB_ENDPOINT, ORGS_ENDPOINT } from '@/lib/orgs/screen-view'
import { QUOTA_REFRESH_ENDPOINT, SCRATCH_ENDPOINT } from '@/lib/orgs/scratch-view'
import { AssistantPanelProvider } from './assistant-panel'
import { ChangeSelectionScreen } from './change-selection-screen'
import { PlanEditor } from './data-migration/plan-editor'
import { ObjectCard } from './data-migration/plan-editor/object-card'
import { EnvironmentSettingsScreen } from './environment-settings-screen'
import { OrgDetailStatus } from './org-detail-status'
import { SandboxesSection } from './orgs/sandboxes-section'
import { ScratchOrgsSection } from './orgs/scratch-orgs-section'
import type { DevHubViewJson } from './orgs/use-orgs-data'
import { PipelineBoard } from './pipeline-board'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))

/* ------------------------------------------------------------ fake server */

const NOW = Date.parse('2025-06-01T12:00:00.000Z')
const READ_AT = '2025-06-01T11:57:00.000Z'
const FRESH_AT = '2025-06-01T12:00:00.000Z'
const meta = (over: Partial<DetailMeta> = {}): DetailMeta => ({ readAt: READ_AT, stale: false, refreshing: false, ...over })

type Reply = { body: unknown; status?: number }
type Pending = { url: string; settle: (reply: Reply) => void }

let fetchMock: ReturnType<typeof vi.fn>
/** Requests answered as soon as they are sent, such as data a screen needs before the one under test. */
let autoReplies: Map<string, Reply>
/** Requests waiting for the test to answer them with `answer`. */
let pending: Pending[]

const toResponse = ({ body, status = 200 }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  autoReplies = new Map()
  pending = []
  fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input)
    const auto = autoReplies.get(url)
    if (auto) return Promise.resolve(toResponse(auto))
    return new Promise<Response>((resolve) => pending.push({ url, settle: (reply) => resolve(toResponse(reply)) }))
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const requested = () => fetchMock.mock.calls.map((call) => String(call[0]))

/** Lets React and pending promises run for a moment, inside `act`. Uses the real `setTimeout`. */
const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))

/** Retries `assertion` until it passes, for up to 2 seconds. */
async function until(assertion: () => void): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      assertion()
      return
    } catch (error) {
      if (attempt >= 200) throw error
      await tick()
    }
  }
}

/** Waits for the screen to send `url`, then answers it with `body` and `status`. */
async function answer(url: string, body: unknown, status = 200): Promise<void> {
  let found: Pending | undefined
  await until(() => {
    found = pending.find((request) => request.url === url)
    expect(found, `request ${url}; pending: ${pending.map((p) => p.url).join(', ')}`).toBeDefined()
  })
  pending.splice(pending.indexOf(found!), 1)
  await act(async () => found!.settle({ body, status }))
}

const fail = (url: string, message: string, status = 500, extra: object = {}) =>
  answer(url, { error: message, ...extra }, status)

/** Exposes the SWR `mutate` of the test's cache, to start a request the way another screen would. */
const swr: { mutate: ScopedMutator | null } = { mutate: null }
function CaptureMutate() {
  const { mutate } = useSWRConfig()
  useEffect(() => {
    swr.mutate = mutate
  }, [mutate])
  return null
}

/** Renders `ui` with its own empty SWR cache and no automatic retries or focus reads. */
function renderScreen(ui: ReactElement) {
  return render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <CaptureMutate />
      {ui}
    </SWRConfig>,
  )
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
/** The OrgDetailStatus row around the Refresh button named `name`. */
const statusRow = (name: string) => within(button(name).parentElement!)

function click(name: string) {
  fireEvent.click(button(name))
}

/** The Refresh button `name` shows that a refresh is running and cannot be pressed again (R3.7). */
function expectBusy(name: string, text: 'Refreshing…' | 'Retrying…') {
  expect(button(name).textContent).toContain(text)
  expect(button(name).disabled).toBe(true)
}

function expectIdle(name: string, text: 'Refresh' | 'Retry' = 'Refresh') {
  expect(button(name).textContent).toBe(text)
  expect(button(name).disabled).toBe(false)
}

/* --------------------------------------------------------------- fixtures */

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

/* ------------------------------------------------------- OrgDetailStatus */

describe('OrgDetailStatus', () => {
  const ready = (over: Partial<Extract<DetailView, { kind: 'ready' }>> = {}): DetailView => ({
    kind: 'ready',
    readAt: READ_AT,
    refreshing: false,
    retrying: false,
    ...over,
  })

  it('calls onRefresh when Refresh is clicked (R3.6)', () => {
    const onRefresh = vi.fn()
    render(<OrgDetailStatus view={ready()} onRefresh={onRefresh} label="environments" />)
    click('Refresh environments')
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('shows "Refreshing…", announces it, and ignores clicks while a refresh runs (R3.7)', () => {
    const onRefresh = vi.fn()
    render(<OrgDetailStatus view={ready({ refreshing: true })} onRefresh={onRefresh} label="environments" />)
    expectBusy('Refresh environments', 'Refreshing…')
    expect(screen.getByRole('status').textContent).toBe('Refreshing environments')
    click('Refresh environments')
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('keeps the Read_Time and shows the warning next to Refresh (R3.8, R7.1)', () => {
    render(
      <OrgDetailStatus
        view={{ kind: 'ready-with-warning', readAt: READ_AT, message: 'sf org list timed out', refreshing: false, retrying: false }}
        onRefresh={() => {}}
        label="environments"
      />,
    )
    expect(screen.getByText('Read 3 minutes ago')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('Could not refresh: sf org list timed out')
    expectIdle('Refresh environments')
  })

  it('calls onRefresh from Retry when nothing could be loaded, and disables Retry while retrying (R7.2, R7.3)', () => {
    const onRefresh = vi.fn()
    const { rerender } = render(
      <OrgDetailStatus view={{ kind: 'error', message: 'No CLI', retrying: false }} onRefresh={onRefresh} label="environments" />,
    )
    expect(screen.getByRole('alert').textContent).toBe('No CLI')
    click('Retry loading environments')
    expect(onRefresh).toHaveBeenCalledTimes(1)
    rerender(<OrgDetailStatus view={{ kind: 'error', message: 'No CLI', retrying: true }} onRefresh={onRefresh} label="environments" />)
    expectBusy('Retry loading environments', 'Retrying…')
  })

  describe('relative Read_Time (R3.9)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      vi.setSystemTime(NOW)
    })

    it('updates the relative text every 30 seconds and stops the timer on unmount', () => {
      const readAt = new Date(NOW - 150_000).toISOString() // 2.5 minutes ago
      const { unmount } = render(<OrgDetailStatus view={ready({ readAt })} onRefresh={() => {}} label="environments" />)
      expect(screen.getByText('Read 2 minutes ago')).toBeTruthy()
      act(() => vi.advanceTimersByTime(29_999))
      expect(screen.getByText('Read 2 minutes ago')).toBeTruthy()
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByText('Read 3 minutes ago')).toBeTruthy()
      // The exact time stays available on hover and focus.
      expect(screen.getByText('Read 3 minutes ago').getAttribute('title')).toBe(new Date(readAt).toLocaleString())
      unmount()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('starts no timer when the current time is fixed', () => {
      render(<OrgDetailStatus view={ready()} onRefresh={() => {}} label="environments" now={NOW} />)
      expect(vi.getTimerCount()).toBe(0)
      act(() => vi.advanceTimersByTime(120_000))
      expect(screen.getByText('Read 3 minutes ago')).toBeTruthy()
    })
  })
})

/* -------------------------------------------- useOrgDetail: pipeline board */

describe('Dashboard pipeline board (useOrgDetail)', () => {
  const KEY = '/api/environments'
  const REFRESH = `${KEY}?refresh=1`
  const NAME = 'Refresh environments'

  async function loaded() {
    renderScreen(<PipelineBoard deployments={[]} />)
    expect(screen.getByText('Loading environments…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: NAME })).toBeNull()
    await answer(KEY, { environments, detail: meta() })
    await until(() => expect(screen.getByText('UAT')).toBeTruthy())
    expect(statusRow(NAME).getByText('Read 3 minutes ago')).toBeTruthy()
  }

  it('Refresh requests ?refresh=1, shows "Refreshing…" with the data kept, then the new data and Read_Time (R3.6, R3.7)', async () => {
    await loaded()
    click(NAME)
    await until(() => expect(requested()).toContain(REFRESH))
    expectBusy(NAME, 'Refreshing…')
    expect(screen.getByText('UAT')).toBeTruthy()

    await answer(REFRESH, { environments: environments.slice(0, 1), detail: meta({ readAt: FRESH_AT }) })
    await until(() => expect(screen.queryByText('UAT')).toBeNull())
    expect(screen.getByText('Dev')).toBeTruthy()
    expect(statusRow(NAME).getByText('Read just now')).toBeTruthy()
    expectIdle(NAME)
  })

  it('a failed Refresh keeps the data and warns; a later successful Refresh clears the warning (R3.8, R7.1, R7.5)', async () => {
    await loaded()
    click(NAME)
    await fail(REFRESH, 'sf org list timed out')
    await until(() => expect(screen.getByRole('alert').textContent).toBe('Could not refresh: sf org list timed out'))
    expect(screen.getByText('UAT')).toBeTruthy()
    expect(statusRow(NAME).getByText('Read 3 minutes ago')).toBeTruthy()
    expectIdle(NAME)

    // A Refresh after a failure is a retry (R7.2).
    click(NAME)
    await until(() => expectBusy(NAME, 'Retrying…'))
    await answer(REFRESH, { environments, detail: meta({ readAt: FRESH_AT }) })
    await until(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(statusRow(NAME).getByText('Read just now')).toBeTruthy()
  })

  it('a later request that succeeds without a Refresh clears the warning (R7.5)', async () => {
    await loaded()
    click(NAME)
    await fail(REFRESH, 'sf org list timed out')
    await until(() => expect(screen.getByRole('alert')).toBeTruthy())

    // Another screen asks for the environments again, as after saving one.
    act(() => {
      void swr.mutate!(KEY)
    })
    await answer(KEY, { environments, detail: meta() })
    await until(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('UAT')).toBeTruthy()
  })

  it('shows the route’s refreshError as a warning next to the Read_Time', async () => {
    renderScreen(<PipelineBoard deployments={[]} />)
    await answer(KEY, { environments, detail: meta({ stale: true, refreshError: { kind: 'timeout', message: 'The CLI is busy.' } }) })
    await until(() => expect(screen.getByRole('alert').textContent).toBe('Could not refresh: The CLI is busy.'))
    expect(screen.getByText('UAT')).toBeTruthy()
  })

  it('Retry after a failed first load requests ?refresh=1 and shows the data (R7.3)', async () => {
    renderScreen(<PipelineBoard deployments={[]} />)
    await fail(KEY, 'Salesforce CLI is not installed.')
    await until(() => expect(screen.getByText('Salesforce CLI is not installed.')).toBeTruthy())
    expect(screen.queryByRole('button', { name: NAME })).toBeNull()
    click('Retry loading environments')
    await until(() => expectBusy('Retry loading environments', 'Retrying…'))
    await answer(REFRESH, { environments, detail: meta({ readAt: FRESH_AT }) })
    await until(() => expect(screen.getByText('UAT')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Retry loading environments' })).toBeNull()
    expect(statusRow(NAME).getByText('Read just now')).toBeTruthy()
  })

  it('updates the relative Read_Time every 30 seconds on screen (R3.9)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(NOW)
    await loaded()
    act(() => vi.advanceTimersByTime(60_000))
    expect(statusRow(NAME).getByText('Read 4 minutes ago')).toBeTruthy()
  })
})

/* --------------------------------------- useOrgDetail: environment settings */

describe('Environment settings error panel (useOrgDetail)', () => {
  const orgs: OrgsWithStatus = { orgs: [org()], environments, fetchedAt: READ_AT, detail: meta() }

  it('Retry requests the org list with ?refresh=1 and replaces the error with the orgs (R7.3)', async () => {
    renderScreen(<EnvironmentSettingsScreen />)
    await fail(ORGS_ENDPOINT, 'The Salesforce CLI (sf) is not installed.', 503, {
      code: 'cli_not_installed',
      installUrl: 'https://developer.salesforce.com/tools/salesforcecli',
    })
    await until(() => expect(screen.getByText('Salesforce CLI not found')).toBeTruthy())
    click('Retry loading org list')
    await until(() => expectBusy('Retry loading org list', 'Retrying…'))
    await answer(`${ORGS_ENDPOINT}?refresh=1`, orgs)
    await until(() => expect(screen.getAllByText('prod@acme.com').length).toBeGreaterThan(0))
    expect(screen.queryByText('Salesforce CLI not found')).toBeNull()
    expectIdle('Refresh org list')
  })
})

/* ------------------------------------------- useOrgDetail: change selection */

describe('Change selection error panel (useOrgDetail)', () => {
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
  const listing = {
    tracking: true,
    changes: [{ id: 'ApexClass:Helper', type: 'ApexClass', name: 'Helper', modifiedBy: 'Ada', lastModified: READ_AT, kind: 'changed' }],
    fetchedAt: FRESH_AT,
    windowDays: 30,
    detail: meta({ readAt: FRESH_AT }),
  } as ChangeListingResponse

  it('Retry requests the listing with ?refresh=1 and shows it (R7.3)', async () => {
    autoReplies.set('/api/deployments/d1', { body: { deployment } })
    autoReplies.set('/api/settings', { body: { settings: { showManagedComponents: false } } })
    renderScreen(
      <AssistantPanelProvider assistantEnabled={false}>
        <ChangeSelectionScreen deploymentId="d1" />
      </AssistantPanelProvider>,
    )
    await fail(KEY, 'Could not reach the org.')
    await until(() => expect(screen.getByText('Could not load changes from Dev.')).toBeTruthy())
    expect(screen.getByText('Could not reach the org.')).toBeTruthy()
    click('Retry loading changes')
    await until(() => expectBusy('Retry loading changes', 'Retrying…'))
    await answer(`${KEY}?refresh=1`, listing)
    await until(() => expect(screen.queryByText('Could not load changes from Dev.')).toBeNull())
    expect(document.querySelector('input[value="ApexClass:Helper"]')).not.toBeNull()
    expect(statusRow('Refresh changes').getByText('Read just now')).toBeTruthy()
  })
})

/* -------------------------- useOrgDetailStatus + usePolledSWR: sandboxes */

describe('Orgs screen: sandboxes (useOrgDetailStatus with usePolledSWR)', () => {
  const KEY = sandboxesEndpoint('prod@acme.com')
  const REFRESH = `${KEY}&refresh=1`
  const NAME = 'Refresh sandboxes'
  const list = (detail: DetailMeta, names = ['QA']): SandboxListJson => ({
    productionOrg: 'prod@acme.com',
    sandboxes: names.map((name, index) => ({
      id: `0GQ00000000000${index}`,
      name,
      licenseType: 'DEVELOPER',
      description: `${name} team`,
      status: 'Completed',
      copyProgress: 100,
      processCreatedDate: '2025-01-01T00:00:00.000Z',
      statusKind: 'completed',
      username: `admin@acme.com.${name.toLowerCase()}`,
      environmentId: null,
    })),
    detail,
  })

  beforeEach(() => {
    autoReplies.set(ORGS_ENDPOINT, {
      body: { orgs: [org({ isDevHub: false })], environments: [], fetchedAt: READ_AT, detail: meta() } satisfies OrgsWithStatus,
    })
  })

  it('Refresh shows "Refreshing…", a failure warns and keeps the rows, and a later Refresh clears it (R3.6 to R3.8, R7.5)', async () => {
    renderScreen(<SandboxesSection />)
    await answer(KEY, list(meta()))
    await until(() => expect(screen.getByText('admin@acme.com.qa')).toBeTruthy())
    expect(statusRow(NAME).getByText('Read 3 minutes ago')).toBeTruthy()

    click(NAME)
    await until(() => expectBusy(NAME, 'Refreshing…'))
    expect(screen.getByText('admin@acme.com.qa')).toBeTruthy()
    await fail(REFRESH, 'SandboxProcess query timed out')
    await until(() => expect(statusRow(NAME).getByRole('alert').textContent).toBe('Could not refresh: SandboxProcess query timed out'))
    expect(screen.getByText('admin@acme.com.qa')).toBeTruthy()
    expectIdle(NAME)

    click(NAME)
    await until(() => expectBusy(NAME, 'Retrying…'))
    await answer(REFRESH, list(meta({ readAt: FRESH_AT }), ['QA', 'UAT']))
    await until(() => expect(screen.getByText('admin@acme.com.uat')).toBeTruthy())
    expect(statusRow(NAME).queryByRole('alert')).toBeNull()
    expect(statusRow(NAME).getByText('Read just now')).toBeTruthy()
  })

  it('ErrorNotice Retry after a failed first load requests ?refresh=1 and shows the rows (R7.3)', async () => {
    renderScreen(<SandboxesSection />)
    await fail(KEY, 'INSUFFICIENT_ACCESS')
    await until(() => expect(screen.getByText('INSUFFICIENT_ACCESS')).toBeTruthy())
    expect(screen.queryByRole('button', { name: NAME })).toBeNull()
    click('Retry loading sandboxes')
    await until(() => expectBusy('Retry loading sandboxes', 'Retrying…'))
    await answer(REFRESH, list(meta({ readAt: FRESH_AT })))
    await until(() => expect(screen.getByText('admin@acme.com.qa')).toBeTruthy())
    expect(screen.queryByText('INSUFFICIENT_ACCESS')).toBeNull()
    expectIdle(NAME)
  })
})

/* ------------------------------------------- useRefreshRun: scratch orgs */

describe('Orgs screen: scratch org quota and list (useRefreshRun)', () => {
  const limits = { active: { max: 3, remaining: 2 }, daily: { max: 6, remaining: 5 } }
  const quotaValue = (detail: DetailMeta) => ({ ...quotaView(limits), gate: creationGate(limits), readAt: detail.readAt, detail })
  const scratchRow = (username: string) => ({
    username,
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
  })
  const devHub = (over: Partial<DevHubViewJson> = {}): DevHubViewJson =>
    ({
      mode: 'cli',
      designation: { username: 'prod@acme.com', alias: 'prod', designatedAt: '2025-05-01T00:00:00.000Z', environmentId: null },
      availability: { available: true },
      reconnect: null,
      quota: { ok: true, value: quotaValue(meta()) },
      scratchOrgs: { ok: true, value: [scratchRow('test-abc@example.com')] },
      scratchOrgsDetail: meta(),
      ...over,
    }) as DevHubViewJson
  const QUOTA = 'Refresh scratch org quota'
  const LIST = 'Refresh scratch orgs'
  const LIST_REFRESH = `${SCRATCH_ENDPOINT}?refresh=1`

  beforeEach(() => {
    autoReplies.set(ORGS_ENDPOINT, { body: { orgs: [org()], environments: [], fetchedAt: READ_AT, detail: meta() } satisfies OrgsWithStatus })
  })

  async function loaded(view = devHub()) {
    renderScreen(<ScratchOrgsSection />)
    await answer(DEV_HUB_ENDPOINT, view)
    await until(() => expect(screen.getByText('test-abc@example.com')).toBeTruthy())
  }

  it('quota Refresh shows "Refreshing…" on the quota only, then the new Read_Time (R3.6, R3.7)', async () => {
    await loaded()
    expect(statusRow(QUOTA).getByText('Read 3 minutes ago')).toBeTruthy()
    click(QUOTA)
    await until(() => expectBusy(QUOTA, 'Refreshing…'))
    expectIdle(LIST)
    await answer(QUOTA_REFRESH_ENDPOINT, quotaValue(meta({ readAt: FRESH_AT })))
    await until(() => expect(statusRow(QUOTA).getByText('Read just now')).toBeTruthy())
    expectIdle(QUOTA)
    expect(statusRow(LIST).getByText('Read 3 minutes ago')).toBeTruthy()
  })

  it('a failed list Refresh keeps the rows and warns; a later Refresh clears it (R3.8, R7.1, R7.5)', async () => {
    await loaded()
    click(LIST)
    await until(() => expectBusy(LIST, 'Refreshing…'))
    await fail(LIST_REFRESH, 'List timed out')
    await until(() => expect(statusRow(LIST).getByRole('alert').textContent).toBe('Could not refresh: List timed out'))
    expect(screen.getByText('test-abc@example.com')).toBeTruthy()
    expect(statusRow(QUOTA).queryByRole('alert')).toBeNull()

    click(LIST)
    await answer(LIST_REFRESH, {
      devHub: 'prod@acme.com',
      scratchOrgs: [scratchRow('test-xyz@example.com')],
      detail: meta({ readAt: FRESH_AT }),
    })
    await until(() => expect(screen.getByText('test-xyz@example.com')).toBeTruthy())
    expect(statusRow(LIST).queryByRole('alert')).toBeNull()
    expect(statusRow(LIST).getByText('Read just now')).toBeTruthy()
  })

  it('quota ErrorNotice Retry reads the quota again and shows it (R7.3)', async () => {
    await loaded(
      devHub({ quota: { ok: false, error: { code: 'cli_error', error: 'Limits are not available' } } as DevHubViewJson['quota'] }),
    )
    expect(screen.getByText('Limits are not available')).toBeTruthy()
    click('Retry loading scratch org quota')
    await until(() => expect(requested()).toContain(QUOTA_REFRESH_ENDPOINT))
    await answer(QUOTA_REFRESH_ENDPOINT, quotaValue(meta({ readAt: FRESH_AT })))
    await until(() => expect(screen.queryByText('Limits are not available')).toBeNull())
    expect(statusRow(QUOTA).getByText('Read just now')).toBeTruthy()
  })
})

/* --------------------------------------------------------- Data plan editor */

describe('Data plan editor (useOrgDetail)', () => {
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

  it('object picker ErrorNotice Retry requests ?refresh=1 and offers the objects (R7.3)', async () => {
    const KEY = `${offeredObjectsEndpoint('p1')}&source=s&target=t`
    renderScreen(<PlanEditor plan={plan} environments={null} locked={false} onSaved={() => {}} />)
    await fail(KEY, 'describe global timed out')
    await until(() => expect(screen.getByText('describe global timed out')).toBeTruthy())
    click('Retry loading objects of both orgs')
    await until(() => expectBusy('Retry loading objects of both orgs', 'Retrying…'))
    await answer(`${KEY}&refresh=1`, { objects: [{ name: 'Account', label: 'Account' }], detail: meta({ readAt: FRESH_AT }) })
    await until(() => expect(screen.getByRole('option', { name: 'Account' })).toBeTruthy())
    expectIdle('Refresh objects of both orgs')
  })

  describe('object card', () => {
    const KEY = describeEndpoint('s', 't', 'Contact')
    const NAME = 'Refresh fields of Contact'
    const view = (detail: DetailMeta): FieldSelectionView & { detail: DetailMeta } => ({
      object: 'Contact',
      fields: [],
      preselected: [],
      externalIdFields: [],
      defaultLookupRules: {},
      suggestedMasks: {},
      detail,
    })
    const card = () =>
      renderScreen(
        <ObjectCard
          idPrefix="c"
          planObject={newPlanObject(view(meta()))}
          filterInput={{ condition: '', limit: '' }}
          sourceEnvId="s"
          targetEnvId="t"
          planObjectNames={['Contact']}
          disabled={false}
          error={null}
          autoCheckToken={null}
          onView={() => {}}
          onChange={() => {}}
          onFilterInput={() => {}}
          onRemove={() => {}}
        />,
      )

    it('Refresh re-reads the describe with ?refresh=1, showing "Refreshing…" until it arrives (R3.2, R3.7)', async () => {
      card()
      expect(screen.getByText('Reading fields from both orgs…')).toBeTruthy()
      await answer(KEY, view(meta()))
      await until(() => expect(statusRow(NAME).getByText('Read 3 minutes ago')).toBeTruthy())
      click(NAME)
      await until(() => expectBusy(NAME, 'Refreshing…'))
      await answer(`${KEY}&refresh=1`, view(meta({ readAt: FRESH_AT })))
      await until(() => expect(statusRow(NAME).getByText('Read just now')).toBeTruthy())
      expectIdle(NAME)
    })

    it('a failed Refresh warns next to Refresh and keeps the fields (R3.8)', async () => {
      card()
      await answer(KEY, view(meta()))
      await until(() => expect(button(NAME)).toBeTruthy())
      click(NAME)
      await fail(`${KEY}&refresh=1`, 'describe Contact timed out')
      await until(() => expect(statusRow(NAME).getByRole('alert').textContent).toBe('Could not refresh: describe Contact timed out'))
      expect(statusRow(NAME).getByText('Read 3 minutes ago')).toBeTruthy()
    })

    it('ErrorNotice Retry after a failed first read requests ?refresh=1 and shows Refresh (R7.3)', async () => {
      card()
      await fail(KEY, 'The Salesforce CLI (sf) is not installed.', 503, { code: 'cli_not_installed' })
      await until(() => expect(screen.getByText('The Salesforce CLI (sf) is not installed.')).toBeTruthy())
      click('Retry loading fields of Contact')
      await until(() => expectBusy('Retry loading fields of Contact', 'Retrying…'))
      await answer(`${KEY}&refresh=1`, view(meta({ readAt: FRESH_AT })))
      await until(() => expect(statusRow(NAME).getByText('Read just now')).toBeTruthy())
      expect(screen.queryByText('The Salesforce CLI (sf) is not installed.')).toBeNull()
    })
  })
})
