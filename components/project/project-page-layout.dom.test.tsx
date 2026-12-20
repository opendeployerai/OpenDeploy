// @vitest-environment jsdom
//
// DOM tests for the Project_Page layout (project-page-ux task 4.4: R3.1 to R3.8).
//
// `project-page.test.ts` checks the static markup of each part from SWR
// fallbacks. These tests render the whole page in jsdom with its data loaded
// through a stubbed `fetch`, and check what a user meets: the header, the
// overview strip, the tab bar, and how tab clicks and keys update the address.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectDetailResponse } from '@/components/project/project-detail-types'
import type { GitPanelData } from '@/lib/projects/git-view'
import type { LocalChangesResult } from '@/lib/projects/local-changes'
import { projectPageState } from '@/lib/projects/project-page-state'
import type { LocalProjectView } from '@/lib/projects/registry'
import { ProjectPage } from './project-page'
import { UNAVAILABLE_RECOVERY_HINT } from './project-overview'

const navigation = vi.hoisted(() => ({ search: '', push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navigation.push }),
  usePathname: () => '/projects/p1',
  useSearchParams: () => new URLSearchParams(navigation.search),
}))

/* ------------------------------------------------------------ fake server */

const API = '/api/projects/p1'
let replies: Map<string, unknown>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  navigation.search = ''
  navigation.push.mockReset()
  replies = new Map()
  // Known GETs answer at once; anything else (file contents, listings) stays pending.
  fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input)
    if (!replies.has(url)) return new Promise<Response>(() => {})
    return Promise.resolve(
      new Response(JSON.stringify(replies.get(url)), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const requested = (url: string) => fetchMock.mock.calls.some(([input]) => String(input) === url)

/* --------------------------------------------------------------- fixtures */

function project(extra: Partial<LocalProjectView> = {}): LocalProjectView {
  return {
    id: 'p1',
    mode: 'sample',
    label: 'Acme App',
    root: '/work/acme-app',
    defaultPackageDir: 'force-app',
    versionControl: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    availability: { available: true },
    ...extra,
  } as LocalProjectView
}

const GIT: GitPanelData = {
  currentBranch: 'feature/login',
  branches: [{ name: 'feature/login', current: true, upstream: null }],
  status: {
    currentBranch: 'feature/login',
    upstream: null,
    ahead: 0,
    behind: 0,
    hasCommits: true,
    staged: [],
    changed: [],
    untracked: [],
  },
  remotes: [],
  hasRemote: false,
  identitySet: true,
}

const CHANGES = {
  status: 'ok',
  baseline: { kind: 'working_tree', currentBranch: 'feature/login', hasCommits: true },
  computedAt: '2026-12-01T10:00:00.000Z',
  changes: [
    {
      id: 'ApexClass:Helper',
      type: 'ApexClass',
      fullName: 'Helper',
      class: 'added',
      files: [{ path: 'force-app/main/default/classes/Helper.cls', class: 'added' }],
    },
    {
      id: 'ApexClass:Billing',
      type: 'ApexClass',
      fullName: 'Billing',
      class: 'modified',
      files: [{ path: 'force-app/main/default/classes/Billing.cls', class: 'modified' }],
    },
  ],
} as LocalChangesResult

function serve(p: LocalProjectView, lastRetrieve: ProjectDetailResponse['lastRetrieve'] = null) {
  const detail: ProjectDetailResponse = {
    project: p,
    packageDirectories: [
      { path: 'force-app', default: true },
      { path: 'unpackaged', default: false },
    ],
    lastRetrieve,
  }
  replies.set(API, detail)
  replies.set(`${API}/changes`, CHANGES)
  replies.set(`${API}/git`, GIT)
  replies.set(`${API}/files`, { dir: '', entries: [] })
  replies.set(`${API}/stories`, { stories: [] })
  replies.set(`${API}/pipeline`, { pipeline: null, board: null })
  replies.set('/api/environments', { environments: [] })
}

async function renderPage(search = '') {
  navigation.search = search
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <ProjectPage projectId="p1" />
    </SWRConfig>,
  )
  await screen.findByRole('heading', { level: 1, name: 'Acme App' })
}

// The badge's sr-only ,  reads as a comma pause; the name tooling trims its space.
const LOCAL_CHANGES_2 = /^Local changes,\s?2$/
const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent)
const expectedPush = (tab: Parameters<typeof projectPageState.serialize>[0]['tab'], path: string | null) =>
  [`/projects/p1${projectPageState.serialize({ tab, path })}`, { scroll: false }]

/* ------------------------------------------------------------------ tests */

describe('Project_Page layout', () => {
  it('shows the header, overview strip, and tabs with the Local changes count (R3.1 to R3.6)', async () => {
    serve(project(), {
      sourceEnvId: 'dev',
      sourceLabel: 'Dev sandbox',
      componentIds: ['ApexClass:Helper'],
      fileCount: 1,
      finishedAt: '2026-12-01T10:00:00.000Z',
    })
    await renderPage()

    const header = screen.getByRole('banner')
    expect(within(header).getByText('/work/acme-app')).toBeTruthy()
    expect(within(header).getByText('Available')).toBeTruthy()
    expect(within(header).getByText('Version control on')).toBeTruthy()
    // The branch comes from the Git data once it loads.
    expect(await within(header).findByTitle('Current branch: feature/login')).toBeTruthy()
    expect(within(header).getByRole('link', { name: 'Pipeline' }).getAttribute('href')).toBe('/projects/p1?tab=pipeline')
    const retrieve = within(header).getByRole('button', { name: 'Retrieve' })
    expect(retrieve.hasAttribute('disabled')).toBe(false)
    expect(retrieve.getAttribute('aria-disabled')).not.toBe('true')

    const overview = screen.getByRole('region', { name: 'Project overview' })
    expect(within(overview).getByText('force-app')).toBeTruthy()
    expect(within(overview).getByText(/\+1 more/).getAttribute('title')).toBe('unpackaged')
    expect(within(overview).getByText(/Dev sandbox/)).toBeTruthy()
    const changesLink = await within(overview).findByRole('link', { name: /2 components/ })
    expect(changesLink.getAttribute('href')).toBe('/projects/p1?tab=changes')
    expect(changesLink.textContent).toContain('(1 added, 1 modified, 0 deleted)')

    expect(tabNames()).toEqual(['Files', 'Local changes, 2', 'User stories', 'Pipeline', 'Git', 'Settings'])
    expect(screen.getByRole('tab', { name: LOCAL_CHANGES_2 })).toBeTruthy()
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Files')
    expect(screen.getByRole('tabpanel', { name: 'Files' })).toBeTruthy()
  })

  it('opens the old tab=changes address on Local changes (R3.7)', async () => {
    serve(project())
    await renderPage('tab=changes')
    expect(screen.getByRole('tab', { selected: true }).textContent).toMatch(/^Local changes/)
  })

  it('keeps the selected file in the address when a tab is clicked (R3.7)', async () => {
    serve(project())
    await renderPage('path=force-app/README.md')
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
    expect(navigation.push).toHaveBeenLastCalledWith(...expectedPush('settings', 'force-app/README.md'))
    fireEvent.click(screen.getByRole('tab', { name: 'Pipeline' }))
    expect(navigation.push).toHaveBeenLastCalledWith(...expectedPush('pipeline', 'force-app/README.md'))
  })

  it('moves between tabs with the arrow, Home, and End keys', async () => {
    serve(project())
    await renderPage()
    const files = screen.getByRole('tab', { name: 'Files' })
    expect(files.tabIndex).toBe(0)
    expect(screen.getByRole('tab', { name: 'Settings' }).tabIndex).toBe(-1)

    act(() => files.focus())
    fireEvent.keyDown(files, { key: 'ArrowLeft' })
    expect(navigation.push).toHaveBeenLastCalledWith(...expectedPush('settings', null))
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Settings' }))

    fireEvent.keyDown(files, { key: 'ArrowRight' })
    expect(navigation.push).toHaveBeenLastCalledWith(...expectedPush('changes', null))
    fireEvent.keyDown(files, { key: 'End' })
    expect(navigation.push).toHaveBeenLastCalledWith(...expectedPush('settings', null))
  })

  it('hides the Git, User stories, and Pipeline tabs and actions while Version_Control is off (R3.1, R3.3, R3.5)', async () => {
    serve(project({ versionControl: false }))
    await renderPage('tab=pipeline')

    const header = screen.getByRole('banner')
    expect(within(header).getByText('Version control off')).toBeTruthy()
    expect(within(header).queryByRole('link', { name: 'Pipeline' })).toBeNull()
    expect(within(header).queryByTitle(/Current branch/)).toBeNull()
    expect(requested(`${API}/git`)).toBe(false)

    await screen.findByRole('tab', { name: LOCAL_CHANGES_2 })
    expect(tabNames()).toEqual(['Files', 'Local changes, 2', 'Settings'])
    // A hidden tab in the address falls back to Files.
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Files')
  })

  it('shows the reason and recovery hint and disables Retrieve while the folder is unavailable (R3.8)', async () => {
    serve(project({ availability: { available: false, reason: 'missing_root' } }))
    await renderPage()

    const header = screen.getByRole('banner')
    expect(within(header).getByText('Unavailable')).toBeTruthy()
    expect(within(header).getByRole('button', { name: 'Retrieve' }).hasAttribute('disabled')).toBe(true)

    const overview = screen.getByRole('region', { name: 'Project overview' })
    expect(overview.textContent).toContain('The project folder cannot be found.')
    expect(overview.textContent).toContain(UNAVAILABLE_RECOVERY_HINT)
    expect(within(overview).queryByText('Package directories')).toBeNull()

    expect(requested(`${API}/changes`)).toBe(false)
    expect(screen.queryByRole('tab', { name: /Local changes, / })).toBeNull()
    expect(screen.getByRole('tabpanel').textContent).toContain('This project is unavailable.')
  })
})
