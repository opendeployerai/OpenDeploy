// @vitest-environment jsdom
//
// DOM tests for the Retrieve_Panel and the Retrieve_Status (project-page-ux
// task 2.6: R1.6 to R1.8, R1.10, R2.2, R2.7, R2.9, R2.12, R2.14 to R2.16).
//
// The panel is rendered on its own behind an opener button, and inside the
// ProjectPage to check the wiring: the status banner polls the job route,
// reloads the project detail and Local_Changes when the job finishes, and
// Retry reopens the panel with the failed job's selection. Requests are
// answered from a stubbed `fetch`: some at once (`autoReplies`), the rest when
// the test calls `answer`, so in-flight states can be seen.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectDetailResponse } from '@/components/project/project-detail-types'
import type { ChangeListingResponse } from '@/lib/changes/selection-view'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { projectPageState } from '@/lib/projects/project-page-state'
import type { ProjectRetrieveJob } from '@/lib/projects/retrieve'
import { toRetrieveJobView, type RetrieveJobView } from '@/lib/projects/retrieve-job-view'
import { ProjectPage } from './project-page'
import { RetrievePanel, type RetrieveInitial } from './retrieve-panel'
import { FILES_MAY_HAVE_CHANGED_TEXT, LOST_TEXT } from './retrieve-status'

const navigation = vi.hoisted(() => ({ search: 'tab=settings', push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navigation.push }),
  usePathname: () => '/projects/p1',
  useSearchParams: () => new URLSearchParams(navigation.search),
}))

/* ------------------------------------------------------------ fake server */

type Reply = { body: unknown; status?: number }
type Pending = { method: string; url: string; body: unknown; settle: (reply: Reply) => void }

let fetchMock: ReturnType<typeof vi.fn>
/** `METHOD url` keys answered as soon as they are sent. */
let autoReplies: Map<string, Reply>
let pending: Pending[]

const toResponse = ({ body, status = 200 }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  navigation.search = 'tab=settings'
  autoReplies = new Map()
  pending = []
  fetchMock = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    const method = (init.method ?? 'GET').toUpperCase()
    const auto = autoReplies.get(`${method} ${url}`)
    if (auto) return Promise.resolve(toResponse(auto))
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    return new Promise<Response>((resolve) =>
      pending.push({ method, url, body, settle: (reply) => resolve(toResponse(reply)) }),
    )
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const calls = (method: string, url: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) => String(input) === url && ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === method,
  ).length

const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))

/** Retries `assertion` until it passes, for up to `ms` milliseconds. */
async function until(assertion: () => void, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    try {
      assertion()
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await tick()
    }
  }
}

/** Waits for a `method url` request, answers it, and returns the JSON body it was sent with. */
async function answer(method: string, url: string, body: unknown, status = 200, ms = 2_000): Promise<unknown> {
  let found: Pending | undefined
  await until(() => {
    found = pending.find((request) => request.method === method && request.url === url)
    expect(found, `request ${method} ${url}; pending: ${pending.map((p) => `${p.method} ${p.url}`).join(', ')}`).toBeDefined()
  }, ms)
  pending.splice(pending.indexOf(found!), 1)
  await act(async () => found!.settle({ body, status }))
  return found!.body
}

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
      {ui}
    </SWRConfig>,
  )
}

/* --------------------------------------------------------------- fixtures */

const PROJECT = 'p1'
const API = `/api/projects/${PROJECT}`
const RETRIEVE_URL = `${API}/retrieve`
const listingUrl = (envId: string) => `${API}/retrieve/changes?sourceEnvId=${envId}`
const jobUrl = (jobId: string) => `${API}/retrieve/${jobId}`
const READ_AT = '2025-06-01T11:57:00.000Z'

const environment = (
  id: string,
  label: string,
  position: number,
  availability: EnvironmentWithStatus['availability'] = { available: true },
): EnvironmentWithStatus => ({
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
  availability,
})

const ENVIRONMENTS = [
  environment('dev', 'Dev', 0),
  environment('uat', 'UAT', 1),
  environment('prod', 'Prod', 2, { available: false, reason: 'disconnected', loginCommand: null }),
]

const change = (type: string, name: string, kind: 'changed' | 'deleted' = 'changed') => ({
  id: `${type}:${name}`,
  type,
  name,
  kind,
  modifiedBy: 'Ada Lovelace',
  lastModified: '2025-05-30T10:00:00.000Z',
})

const listing = (changes: ReturnType<typeof change>[]): ChangeListingResponse => ({
  tracking: false,
  changes,
  fetchedAt: READ_AT,
  windowDays: 7,
  detail: { readAt: READ_AT, stale: false, refreshing: false },
})

const DEV_CHANGES = [
  change('ApexClass', 'Alpha'),
  change('ApexClass', 'Beta'),
  change('CustomObject', 'Gamma__c'),
  change('ApexClass', 'Old', 'deleted'),
]
const UAT_CHANGES = [change('ApexClass', 'UatOnly'), change('Flow', 'Onboard')]

function serveEnvironmentsAndListings() {
  autoReplies.set('GET /api/environments', {
    body: { environments: ENVIRONMENTS, detail: { readAt: READ_AT, stale: false, refreshing: false } },
  })
  autoReplies.set(`GET ${listingUrl('dev')}`, { body: listing(DEV_CHANGES) })
  autoReplies.set(`GET ${listingUrl('uat')}`, { body: listing(UAT_CHANGES) })
}

const job = (over: Partial<ProjectRetrieveJob> = {}): ProjectRetrieveJob => ({
  id: 'job-1',
  mode: 'cli',
  projectId: PROJECT,
  projectLabel: 'Sample',
  sourceEnvId: 'dev',
  sourceLabel: 'Dev',
  selection: { kind: 'changes', changeIds: ['ApexClass:Alpha'] },
  status: 'running',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  componentIds: [],
  files: [],
  message: null,
  error: null,
  filesUnchanged: true,
  ...over,
})

const view = (over: Partial<ProjectRetrieveJob> = {}): RetrieveJobView => toRetrieveJobView(job(over))

/* ------------------------------------------------------------------ helpers */

const checkbox = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name })
const radio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name: new RegExp(`^${name}`) })
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name })
const headerBox = () => checkbox('Select all shown changes')
const count = () => screen.getByText(/of \d+ selected$/).textContent

/** An opener button and the panel, as the Project_Page wires them. */
function PanelHarness({ initial, onStarted }: { initial?: RetrieveInitial; onStarted: (job: RetrieveJobView) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open retrieve
      </button>
      <RetrievePanel projectId={PROJECT} open={open} onOpenChange={setOpen} initial={initial} onStarted={onStarted} />
    </>
  )
}

async function openPanel(onStarted: (job: RetrieveJobView) => void = () => {}, initial?: RetrieveInitial) {
  renderScreen(<PanelHarness onStarted={onStarted} initial={initial} />)
  const opener = button('Open retrieve')
  opener.focus()
  await act(async () => fireEvent.click(opener))
  await until(() => expect(screen.getByRole('dialog')).toBeTruthy())
  return opener
}

const waitForRows = (name: string) => until(() => expect(checkbox(name)).toBeTruthy())

/* --------------------------------------------------------- Retrieve_Panel */

describe('RetrievePanel', () => {
  beforeEach(serveEnvironmentsAndListings)

  it('lists every environment and disables an unavailable one with its reason (R2.2)', async () => {
    await openPanel()
    await waitForRows('Select ApexClass Alpha')

    expect(radio('Dev').checked).toBe(true)
    expect(radio('Dev').disabled).toBe(false)
    expect(radio('UAT').disabled).toBe(false)
    const prod = radio('Prod')
    expect(prod.disabled).toBe(true)
    const reason = document.getElementById(prod.getAttribute('aria-describedby')!)
    expect(reason?.textContent).toBe('Unavailable: org not connected')
  })

  it('names each checkbox by type and name and shows deleted Changes as not selectable (R2.9, R2.16)', async () => {
    await openPanel()
    await waitForRows('Select ApexClass Alpha')

    for (const name of ['Select ApexClass Alpha', 'Select ApexClass Beta', 'Select CustomObject Gamma__c']) {
      expect(checkbox(name).disabled).toBe(false)
    }
    const deleted = checkbox('Select ApexClass Old')
    expect(deleted.disabled).toBe(true)
    expect(within(deleted.closest('tr')!).getByText('Deleted in the org')).toBeTruthy()
    expect(count()).toBe('0 of 4 selected')
    expect(button('Retrieve').disabled).toBe(true)
  })

  it('filters by text and type, and the header checkbox selects and clears only what is shown (R2.7, R2.8)', async () => {
    await openPanel()
    await waitForRows('Select ApexClass Alpha')

    // Select a Change that the filter will hide.
    fireEvent.click(checkbox('Select CustomObject Gamma__c'))

    fireEvent.change(screen.getByRole('combobox', { name: 'Metadata type' }), { target: { value: 'ApexClass' } })
    expect(screen.queryByRole('checkbox', { name: 'Select CustomObject Gamma__c' })).toBeNull()
    expect(headerBox().indeterminate).toBe(false)

    fireEvent.click(headerBox())
    expect(checkbox('Select ApexClass Alpha').checked).toBe(true)
    expect(checkbox('Select ApexClass Beta').checked).toBe(true)
    expect(checkbox('Select ApexClass Old').checked).toBe(false)
    expect(headerBox().checked).toBe(true)
    expect(count()).toBe('3 of 4 selected')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter changes by type or name' }), { target: { value: 'ALP' } })
    expect(screen.queryByRole('checkbox', { name: 'Select ApexClass Beta' })).toBeNull()

    fireEvent.click(headerBox()) // clears only Alpha
    expect(checkbox('Select ApexClass Alpha').checked).toBe(false)
    expect(count()).toBe('2 of 4 selected')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter changes by type or name' }), { target: { value: '' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Metadata type' }), { target: { value: '' } })
    expect(checkbox('Select ApexClass Beta').checked).toBe(true)
    expect(checkbox('Select CustomObject Gamma__c').checked).toBe(true)
    expect(headerBox().indeterminate).toBe(true)
  })

  it('clears the selection when the source environment changes (R2.12)', async () => {
    await openPanel()
    await waitForRows('Select ApexClass Alpha')
    fireEvent.click(checkbox('Select ApexClass Alpha'))
    expect(count()).toBe('1 of 4 selected')

    fireEvent.click(radio('UAT'))
    await waitForRows('Select ApexClass UatOnly')
    expect(count()).toBe('0 of 2 selected')
    expect(checkbox('Select ApexClass UatOnly').checked).toBe(false)

    fireEvent.click(radio('Dev'))
    await waitForRows('Select ApexClass Alpha')
    expect(checkbox('Select ApexClass Alpha').checked).toBe(false)
  })

  it('stays open with the selection and shows the message when the retrieve is refused (R2.14)', async () => {
    const onStarted = vi.fn()
    await openPanel(onStarted)
    await waitForRows('Select ApexClass Alpha')
    fireEvent.click(checkbox('Select ApexClass Alpha'))
    fireEvent.click(button('Retrieve'))

    const sent = await answer('POST', RETRIEVE_URL, { error: 'A retrieve is already running for this project.', code: 'retrieve_running' }, 409)
    expect(sent).toEqual({ sourceEnvId: 'dev', changeIds: ['ApexClass:Alpha'] })
    await until(() => expect(screen.getByRole('alert').textContent).toBe('A retrieve is already running for this project.'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(checkbox('Select ApexClass Alpha').checked).toBe(true)
    expect(button('Retrieve').disabled).toBe(false)
    expect(onStarted).not.toHaveBeenCalled()
  })

  it('closes when the job starts, passes the job on, and returns focus to the opener (R2.15, R2.16)', async () => {
    const onStarted = vi.fn()
    const opener = await openPanel(onStarted)
    await waitForRows('Select ApexClass Alpha')
    fireEvent.click(checkbox('Select ApexClass Alpha'))
    fireEvent.click(checkbox('Select ApexClass Beta'))
    fireEvent.click(button('Retrieve'))

    const started = job({ selection: { kind: 'changes', changeIds: ['ApexClass:Alpha', 'ApexClass:Beta'] } })
    await answer('POST', RETRIEVE_URL, { job: started }, 202)
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onStarted).toHaveBeenCalledTimes(1)
    expect(onStarted.mock.calls[0][0]).toEqual(toRetrieveJobView(started))
    await until(() => expect(document.activeElement).toBe(opener))
  })

  it('opens with the Environment and Changes of `initial` selected (R1.8)', async () => {
    await openPanel(() => {}, { sourceEnvId: 'uat', changeIds: ['Flow:Onboard'] })
    await waitForRows('Select Flow Onboard')
    expect(radio('UAT').checked).toBe(true)
    expect(checkbox('Select Flow Onboard').checked).toBe(true)
    expect(checkbox('Select ApexClass UatOnly').checked).toBe(false)
    expect(count()).toBe('1 of 2 selected')
  })
})

/* ------------------------------------------- Retrieve_Status on the page */

describe('ProjectPage retrieve flow', () => {
  const DETAIL: ProjectDetailResponse = {
    project: {
      id: PROJECT,
      mode: 'cli',
      label: 'Sample',
      root: 'C:/work/sample',
      defaultPackageDir: 'force-app',
      versionControl: false,
      createdAt: '2025-01-01T00:00:00.000Z',
      availability: { available: true },
    },
    packageDirectories: [{ path: 'force-app', default: true }],
    lastRetrieve: null,
  }

  beforeEach(() => {
    serveEnvironmentsAndListings()
    autoReplies.set(`GET ${API}`, { body: DETAIL })
    autoReplies.set(`GET ${API}/changes`, {
      body: { status: 'no_baseline', message: 'No retrieve yet.', offerRetrieve: true },
    })
  })

  const banner = () => screen.getByRole('region', { name: 'Retrieve status' })

  /** Opens the panel from the header, selects Alpha, and starts the retrieve with `started`. */
  async function startRetrieve(started: ProjectRetrieveJob) {
    renderScreen(<ProjectPage projectId={PROJECT} />)
    await until(() => expect(button('Retrieve').disabled).toBe(false))
    fireEvent.click(button('Retrieve'))
    await waitForRows('Select ApexClass Alpha')
    fireEvent.click(checkbox('Select ApexClass Alpha'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Retrieve' }))
    await answer('POST', RETRIEVE_URL, { job: started }, 202)
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
  }

  it('shows the running job, then the counts and a Local changes link, and reloads the detail and Local_Changes (R1.6, R1.7)', async () => {
    await startRetrieve(job())

    await answer('GET', jobUrl('job-1'), { job: view() })
    await until(() => expect(within(banner()).getByText('Retrieving 1 change from Dev')).toBeTruthy())
    // Focusable but disabled while running, so the panel can return focus to it (R1.5, R2.16).
    const running = screen.getByRole('button', { name: 'Retrieving…' })
    expect(running.getAttribute('aria-disabled')).toBe('true')
    expect(running.hasAttribute('disabled')).toBe(false)

    const detailCalls = calls('GET', API)
    const changesCalls = calls('GET', `${API}/changes`)
    const done = view({
      status: 'succeeded',
      finishedAt: new Date().toISOString(),
      componentIds: ['ApexClass:Alpha'],
      files: ['force-app/main/default/classes/Alpha.cls', 'force-app/main/default/classes/Alpha.cls-meta.xml'],
    })
    // The second poll comes after RETRIEVE_JOB_POLL_MS (2 s).
    await answer('GET', jobUrl('job-1'), { job: done }, 200, 5_000)

    await until(() => expect(within(banner()).getByText('Retrieved 1 component (2 files) from Dev')).toBeTruthy())
    const link = within(banner()).getByRole('link', { name: 'View local changes' })
    // The default tab may be omitted from the address, so read the link the way the page does.
    const href = new URL(link.getAttribute('href')!, 'http://localhost')
    expect(href.pathname).toBe('/projects/p1')
    expect(projectPageState.parse(href.searchParams).tab).toBe('changes')
    await until(() => {
      expect(calls('GET', API)).toBeGreaterThan(detailCalls)
      expect(calls('GET', `${API}/changes`)).toBeGreaterThan(changesCalls)
    })
    expect(document.querySelector('[data-slot="retrieve-announcer"]')?.textContent).toContain('Retrieved 1 component')

    fireEvent.click(within(banner()).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('region', { name: 'Retrieve status' })).toBeNull()
  }, 15_000)

  it('shows the failure message and Retry reopens the panel with the same selection (R1.8, R1.9)', async () => {
    await startRetrieve(job())

    const failed = view({
      status: 'failed',
      finishedAt: new Date().toISOString(),
      message: 'INVALID_CROSS_REFERENCE_KEY: no such component',
      filesUnchanged: false,
    })
    await answer('GET', jobUrl('job-1'), { job: failed })

    await until(() => expect(within(banner()).getByText('The retrieve from Dev failed.')).toBeTruthy())
    expect(within(banner()).getByText('INVALID_CROSS_REFERENCE_KEY: no such component')).toBeTruthy()
    expect(within(banner()).getByText(FILES_MAY_HAVE_CHANGED_TEXT)).toBeTruthy()
    expect(button('Retrieve').disabled).toBe(false)

    fireEvent.click(within(banner()).getByRole('button', { name: 'Retry' }))
    await waitForRows('Select ApexClass Alpha')
    expect(radio('Dev').checked).toBe(true)
    expect(checkbox('Select ApexClass Alpha').checked).toBe(true)
    expect(checkbox('Select ApexClass Beta').checked).toBe(false)
    expect(count()).toBe('1 of 4 selected')
  })

  it('says the result is no longer available and stops polling on a 404 (R1.10)', async () => {
    await startRetrieve(job())

    await answer('GET', jobUrl('job-1'), { error: { code: 'job_not_found', message: 'Not found.' } }, 404)
    await until(() => expect(within(banner()).getByText(LOST_TEXT)).toBeTruthy())
    const polls = calls('GET', jobUrl('job-1'))
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 2_500)))
    expect(calls('GET', jobUrl('job-1'))).toBe(polls)
    expect(button('Retrieve').disabled).toBe(false)
  }, 10_000)
})
