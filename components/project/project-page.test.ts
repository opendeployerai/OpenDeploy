import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'
import { GitPanel } from '@/components/git-panel'
import { FilesTab } from '@/components/project/files-tab'
import { KindChip, LocalChangesTab } from '@/components/project/local-changes-tab'
import type { ProjectDetailResponse } from '@/components/project/project-detail-types'
import { ProjectHeader } from '@/components/project/project-header'
import { ProjectPage } from '@/components/project/project-page'
import { ProjectOverview, UNAVAILABLE_RECOVERY_HINT } from '@/components/project/project-overview'
import { SettingsTab } from '@/components/project/settings-tab'
import { fileContentUrl, SourceViewer } from '@/components/project/source-viewer'
import { StoriesPanel } from '@/components/stories-screen'
import type { FileView } from '@/lib/projects/files-view'
import type { GitPanelData } from '@/lib/projects/git-view'
import type { LocalChangesResult } from '@/lib/projects/local-changes'
import type { LocalProjectView } from '@/lib/projects/registry'

const nav = vi.hoisted(() => ({ search: '' }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => '/projects/p1',
  useSearchParams: () => new URLSearchParams(nav.search),
}))

const API = '/api/projects/p1'
const noop = () => {}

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

function detail(p: LocalProjectView, lastRetrieve: ProjectDetailResponse['lastRetrieve'] = null): ProjectDetailResponse {
  return {
    project: p,
    packageDirectories: [
      { path: 'force-app', default: true },
      { path: 'unpackaged', default: false },
    ],
    lastRetrieve,
  }
}

function gitData(extra: Partial<GitPanelData> = {}): GitPanelData {
  return {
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
    ...extra,
  }
}

const okChanges: LocalChangesResult = {
  status: 'ok',
  baseline: { kind: 'working_tree', currentBranch: 'feature/login', hasCommits: true },
  computedAt: '2026-12-01T10:00:00.000Z',
  changes: [
    {
      id: 'ApexClass:pkg__Billing',
      type: 'ApexClass',
      fullName: 'pkg__Billing',
      class: 'modified',
      files: [{ path: 'force-app/main/default/classes/pkg__Billing.cls', class: 'modified' }],
      namespace: 'pkg',
      displayName: 'Billing',
    },
    {
      id: 'ApexClass:Helper',
      type: 'ApexClass',
      fullName: 'Helper',
      class: 'added',
      files: [{ path: 'force-app/main/default/classes/Helper.cls', class: 'added' }],
    },
    {
      id: 'CustomObject:Invoice__c',
      type: 'CustomObject',
      fullName: 'Invoice__c',
      class: 'deleted',
      files: [{ path: 'force-app/main/default/objects/Invoice__c/Invoice__c.object-meta.xml', class: 'deleted' }],
    },
  ],
} as LocalChangesResult

function render(element: ReactElement, fallback: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(SWRConfig, { value: { provider: () => new Map(), fallback } }, element),
  )
}

function renderPage(
  search: string,
  {
    p = project(),
    git = gitData(),
    changes = okChanges,
    lastRetrieve = null as ProjectDetailResponse['lastRetrieve'],
  } = {},
): string {
  nav.search = search
  return render(createElement(ProjectPage, { projectId: 'p1' }), {
    [API]: detail(p, lastRetrieve),
    [`${API}/changes`]: changes,
    [`${API}/git`]: git,
    [`${API}/stories`]: { stories: [] },
    [`${API}/pipeline`]: { pipeline: null, board: null },
    '/api/environments': { environments: [] },
    [`${API}/files`]: { dir: '', entries: [] },
  })
}

/** Each tab's label text, before any count badge. */
const tabLabels = (html: string) => [...html.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1])

describe('Project_Page tabs', () => {
  it('shows every tab in order and opens on Files (R3.5)', () => {
    const html = renderPage('')
    expect(tabLabels(html)).toEqual(['Files', 'Local changes', 'User stories', 'Pipeline', 'Git', 'Settings'])
    expect(html).toMatch(/aria-selected="true"[^>]*>Files</)
    expect(html).toContain('data-slot="files-tab"')
  })

  it('hides User stories, Pipeline, and Git while Version_Control is off (R3.5)', () => {
    const html = renderPage('', { p: project({ versionControl: false }) })
    expect(tabLabels(html)).toEqual(['Files', 'Local changes', 'Settings'])
  })

  it('falls back to Files when the address asks for a hidden tab (R3.5)', () => {
    const html = renderPage('?tab=git', { p: project({ versionControl: false }) })
    expect(html).toContain('data-slot="files-tab"')
    expect(html).not.toContain('data-slot="git-tab"')
  })

  it('keeps the old tab=changes address on Local changes (R3.7)', () => {
    const html = renderPage('?tab=changes')
    expect(html).toMatch(/aria-selected="true"[^>]*>Local changes</)
    expect(html).toContain('data-slot="changes-tab"')
  })

  it('shows the Local_Changes count on the Local changes tab (R3.6)', () => {
    const html = renderPage('')
    expect(html).toMatch(/id="project-tab-changes"[^>]*>Local changes<span data-slot="tab-count"[^>]*><span class="sr-only">, <\/span>3<\/span>/)
    expect(renderPage('', { changes: { status: 'no_baseline', message: 'x', offerRetrieve: true } })).not.toContain('data-slot="tab-count"')
  })

  it('opens the tab in the address (R3.5)', () => {
    expect(renderPage('?tab=settings')).toContain('data-slot="settings-tab"')
    expect(renderPage('?tab=git')).toContain('data-slot="git-tab"')
    expect(renderPage('?tab=stories')).toContain('data-slot="stories-tab"')
  })

  it('shows the overview strip above the tabs (R3.4)', () => {
    const html = renderPage('')
    expect(html).toContain('aria-label="Project overview"')
    expect(html).toContain('sm:grid-cols-3')
    expect(html.indexOf('data-slot="project-overview"')).toBeLessThan(html.indexOf('role="tablist"'))
  })
})

describe('ProjectHeader (R3.1, R3.2, R3.3)', () => {
  const header = (
    p: LocalProjectView,
    currentBranch: string | null = 'main',
    extra: { isRetrieving?: boolean; pipelineHref?: string } = {},
  ) =>
    render(
      createElement(ProjectHeader, {
        project: p,
        currentBranch,
        isRetrieving: extra.isRetrieving ?? false,
        onRetrieve: noop,
        pipelineHref: extra.pipelineHref ?? '/projects/p1?tab=pipeline',
      }),
    )
  const retrieveButton = (html: string) => /<button[^>]*data-slot="retrieve-action"[^>]*>/.exec(html)?.[0] ?? ''

  it('shows label, root, status pills, branch with icon, and Retrieve', () => {
    const html = header(project())
    expect(html).toMatch(/<h1[^>]*>Acme App<\/h1>/)
    expect(html).toContain('/work/acme-app')
    expect(html).toMatch(/data-slot="availability-badge" data-tone="success"[\s\S]*?Available<\/span>/)
    expect(html).toMatch(/data-slot="vc-badge" data-tone="info"[\s\S]*?Version control on<\/span>/)
    expect(html).toContain('data-slot="branch-chip"')
    expect(html).toContain('title="Current branch: main"')
    expect(html).toMatch(/data-slot="branch-chip"[^>]*><svg[^>]*aria-hidden="true"/)
    expect(retrieveButton(html)).not.toMatch(/ (aria-)?disabled=/)
  })

  it('shows the Pipeline action only while Version_Control is on', () => {
    const link = /<a[^>]*data-slot="pipeline-action"[^>]*>/.exec(header(project()))?.[0] ?? ''
    expect(link).toContain('href="/projects/p1?tab=pipeline"')
    expect(header(project({ versionControl: false }))).not.toContain('data-slot="pipeline-action"')
  })

  it('hides the branch chip while Version_Control is off or the branch is unknown', () => {
    const off = header(project({ versionControl: false }))
    expect(off).toMatch(/data-slot="vc-badge" data-tone="neutral"[\s\S]*?Version control off<\/span>/)
    expect(off).not.toContain('data-slot="branch-chip"')
    expect(header(project(), null)).not.toContain('data-slot="branch-chip"')
  })

  it('marks an unavailable project and disables Retrieve natively', () => {
    const html = header(project({ availability: { available: false, reason: 'missing_root' } }))
    expect(html).toMatch(/data-slot="availability-badge" data-tone="danger"[\s\S]*?Unavailable<\/span>/)
    expect(retrieveButton(html)).toMatch(/ disabled=""/)
    expect(retrieveButton(html)).not.toContain('aria-disabled="true"')
  })

  it('keeps Retrieve focusable but aria-disabled while a retrieve runs (R1.5, R2.16)', () => {
    const html = header(project(), 'main', { isRetrieving: true })
    const button = retrieveButton(html)
    expect(button).toContain('aria-disabled="true"')
    expect(button).not.toMatch(/ disabled=/)
    expect(html).toContain('Retrieving…')
  })

  it('takes the branch chip from the Git data on the page', () => {
    expect(renderPage('')).toContain('title="Current branch: feature/login"')
  })
})

describe('ProjectOverview (R3.4, R3.8)', () => {
  const overview = (
    p: LocalProjectView,
    extra: Partial<Parameters<typeof ProjectOverview>[0]> = {},
  ) =>
    render(
      createElement(ProjectOverview, {
        project: p,
        packageDirectories: detail(p).packageDirectories,
        lastRetrieve: null,
        changes: okChanges,
        changesHref: '/projects/p1?tab=changes',
        ...extra,
      }),
    )

  it('shows the default directory with "+N more", the last retrieve, and the change counts', () => {
    const html = overview(project(), {
      lastRetrieve: {
        sourceEnvId: 'dev',
        sourceLabel: 'Dev sandbox',
        componentIds: ['ApexClass:A'],
        fileCount: 1,
        finishedAt: '2026-12-01T10:00:00.000Z',
      },
    })
    expect(html).toContain('Package directories')
    expect(html).toContain('force-app')
    expect(html).toMatch(/title="unpackaged"[^>]*>\+1 more/)
    expect(html).toContain('Dev sandbox')
    expect(html).toContain('dateTime="2026-12-01T10:00:00.000Z"')
    expect(html).toMatch(/<a[^>]*href="\/projects\/p1\?tab=changes"/)
    expect(html).toContain('3 components')
    expect(html).toContain('(1 added, 1 modified, 1 deleted)')
  })

  it('says Never without a retrieve and handles a missing baseline', () => {
    const html = overview(project(), {
      packageDirectories: [],
      changes: { status: 'no_baseline', message: 'x', offerRetrieve: true },
    })
    expect(html).toContain('Never')
    expect(html).toContain('No baseline yet')
    expect(html).not.toContain('more')
  })

  it('shows the reason and recovery hint instead while unavailable (R3.8)', () => {
    const html = overview(project({ availability: { available: false, reason: 'missing_root' } }))
    expect(html).toContain('The project folder cannot be found.')
    expect(html).toContain(UNAVAILABLE_RECOVERY_HINT)
    expect(html).not.toContain('Package directories')
  })
})

describe('LocalChangesTab', () => {
  const tab = (result: LocalChangesResult | null, versionControl = true) =>
    render(
      createElement(LocalChangesTab, {
        projectId: 'p1',
        versionControl,
        result,
        isLoading: false,
        error: null,
        isRefreshing: false,
        onRefresh: noop,
        onRetrieve: noop,
      }),
      { [`${API}/stories`]: { stories: [] }, '/api/environments': { environments: [] } },
    )

  it('groups changes by type with ComponentName, namespace badge, and kind (R4.1)', () => {
    const html = tab(okChanges)
    expect(html).toContain('ApexClass (2)')
    expect(html).toContain('CustomObject (1)')
    expect(html.indexOf('ApexClass (2)')).toBeLessThan(html.indexOf('CustomObject (1)'))
    expect(html).toContain('title="pkg__Billing"')
    expect(html).toContain('aria-label="Namespace pkg"')
    expect(html).toMatch(/>Billing<\/span>/)
    expect(html).toContain('(full name pkg__Billing)')
    expect(html).toMatch(/>Helper<\/span>/)
    expect(html.match(/data-slot="local-change"/g)).toHaveLength(3)
    for (const kind of ['Added', 'Modified', 'Deleted']) expect(html).toContain(`>${kind}</span>`)
  })

  it('states the baseline and a summary (R4.2)', () => {
    const html = tab(okChanges)
    expect(html).toMatch(/data-slot="baseline"[^>]*>Compared with the Git working tree on feature\/login\.</)
    expect(html).toContain('3 components changed: 1 added, 1 modified, 1 deleted')
    const snapshot = tab({
      ...okChanges,
      baseline: { kind: 'retrieve_snapshot', sourceEnvId: 'dev', sourceLabel: 'Dev sandbox', finishedAt: 'x' },
    } as LocalChangesResult)
    expect(snapshot).toContain('Compared with the last retrieve from Dev sandbox (x).')
  })

  it('offers filters, and Git actions only with Version_Control (R4.4, R4.5)', () => {
    const on = tab(okChanges)
    expect(on).toContain('aria-label="Filter local changes"')
    expect(on).toContain('pkg (1)')
    expect(on).toContain('>Stage</button>')
    expect(on).toContain('Add to user story')
    expect(on).toContain('Deploy selected')
    const off = tab(okChanges, false)
    expect(off).not.toContain('>Stage</button>')
    expect(off).not.toContain('Add to user story')
    expect(off).toContain('Deploy selected')
  })

  it('offers a Retrieve when there is no baseline', () => {
    const html = tab({ status: 'no_baseline', message: 'There is no baseline to compare against yet.', offerRetrieve: true })
    expect(html).toContain('There is no baseline to compare against yet.')
    expect(html).toMatch(/<button[^>]*>Retrieve from an environment<\/button>/)
    expect(html).not.toContain('data-slot="local-change"')
  })

  it('shows Git errors as alerts', () => {
    const html = tab({ status: 'git_error', kind: 'invalid_path', message: 'Git failed.' })
    expect(html).toMatch(/role="alert"[^>]*>Git failed\.</)
  })

  it('renders KindChip with the change kind label', () => {
    expect(render(createElement(KindChip, { kind: 'deleted' }))).toMatch(/text-destructive[^>]*>Deleted</)
  })
})

describe('Source_Viewer (R5.5, R5.6, R5.8)', () => {
  const classPath = 'force-app/main/default/classes/pkg__Billing.cls'
  const component = {
    type: 'ApexClass',
    fullName: 'pkg__Billing',
    displayName: 'Billing',
    namespace: 'pkg',
    files: [classPath, `${classPath}-meta.xml`],
  }
  const viewer = (path: string, view: FileView) =>
    render(createElement(SourceViewer, { projectId: 'p1', path, onOpen: noop, onRetrieve: noop }), {
      [fileContentUrl('p1', path)]: view,
    })

  it('asks for a file when none is selected', () => {
    const html = render(createElement(SourceViewer, { projectId: 'p1', path: null, onOpen: noop, onRetrieve: noop }))
    expect(html).toContain('Select a file to see its contents.')
  })

  it('shows text with highlighting, the component, and its other files', () => {
    const html = viewer(classPath, {
      path: classPath,
      size: 2048,
      kind: 'text',
      language: 'apex',
      text: 'public class Billing {}',
      html: '<pre class="shiki"><code><span class="line">public class Billing {}</span></code></pre>',
      changeKind: 'modified',
      component,
    })
    expect(html).toContain('Apex · 2.0 KB')
    expect(html).toContain('data-slot="source-code"')
    expect(html).toContain('<pre class="shiki">')
    expect(html).toContain('data-slot="file-component"')
    expect(html).toContain('aria-label="Namespace pkg"')
    expect(html).toMatch(/>Billing<\/span>/)
    expect(html).toContain('Other files of this component')
    expect(html).toContain(`${classPath}-meta.xml</button>`)
    expect(html).toContain('Show changes')
    expect(html).toContain('Copy path')
    expect(html).toMatch(/<button[^>]*>Copy contents<\/button>/)
    expect(html).not.toMatch(/disabled=""[^>]*>Copy contents/)
  })

  it('shows plain text when there is no highlighted HTML', () => {
    const html = viewer('force-app/notes.txt', { path: 'force-app/notes.txt', size: 5, kind: 'text', language: 'text', text: 'a < b' })
    expect(html).toContain('a &lt; b')
    expect(html).not.toContain('Show changes')
    expect(html).not.toContain('data-slot="file-component"')
  })

  it('shows size and type instead of binary contents', () => {
    const path = 'force-app/main/default/staticresources/logo.png'
    const html = viewer(path, { path, size: 3 * 1024, kind: 'binary', language: 'text' })
    expect(html).toContain('data-slot="file-notice"')
    expect(html).toContain('This file contains binary data, so its contents are not shown.')
    expect(html).toContain('3.0 KB')
    expect(html).toContain('Binary file (.png)')
    expect(html).not.toContain('data-slot="source-code"')
    expect(html).toMatch(/disabled=""[^>]*>Copy contents/)
  })

  it('shows size and type instead of contents over 2 MB, with the component', () => {
    const html = viewer(classPath, { path: classPath, size: 3 * 1024 * 1024, kind: 'too_large', language: 'apex', component })
    expect(html).toContain('This file is larger than 2 MB, so its contents are not shown.')
    expect(html).toContain('3.0 MB')
    expect(html).toContain('Large file (.cls)')
    expect(html).toContain('data-slot="file-component"')
    expect(html).not.toContain('data-slot="source-code"')
  })

  it('is part of the Files tab, with the File_Tree and its change marks (R5.1, R5.4)', () => {
    const html = render(
      createElement(FilesTab, { projectId: 'p1', path: classPath, onOpen: noop, onRetrieve: noop }),
      {
        [`${API}/files`]: { dir: '', entries: [{ name: 'force-app', path: 'force-app', kind: 'dir' }] },
        [`${API}/files?dir=force-app`]: {
          dir: 'force-app',
          entries: [
            { name: 'main', path: 'force-app/main', kind: 'dir' },
            { name: 'README.md', path: 'force-app/README.md', kind: 'file', changeKind: 'added' },
          ],
        },
        [`${API}/files?dir=force-app%2Fmain`]: { dir: 'force-app/main', entries: [] },
        [fileContentUrl('p1', classPath)]: { path: classPath, size: 10, kind: 'text', language: 'apex', text: 'x' },
      },
    )
    expect(html).toContain('data-slot="file-tree"')
    // The folders that lead to the selected file are open.
    expect(html).toMatch(/aria-expanded="true"[^>]*>.*?force-app<\/span>/)
    expect(html).toContain('README.md')
    expect(html).toMatch(/README\.md<\/span><span[^>]*>Added<\/span>/)
    expect(html).toContain('data-slot="source-viewer"')
  })
})

describe('Settings tab (R3.6)', () => {
  const settings = (p: LocalProjectView, git: GitPanelData | null) =>
    render(createElement(SettingsTab, { project: p, available: true, git, onChanged: noop, onRemoved: noop }))

  it('shows the project, Version_Control, Remote, and remove panels', () => {
    const html = settings(
      project(),
      gitData({ remotes: [{ name: 'origin', fetchUrl: 'https://example.com/acme.git', pushUrl: null }], hasRemote: true }),
    )
    for (const slot of ['settings-project-panel', 'settings-vc-panel', 'settings-remote-panel', 'settings-remove-panel']) {
      expect(html).toContain(`data-slot="${slot}"`)
    }
    expect(html).toContain('Acme App')
    expect(html).toContain('/work/acme-app')
    expect(html).toContain('Version control on')
    expect(html).toContain('Turn off Git')
    expect(html).toContain('href="/projects/p1/pipeline/setup"')
    expect(html).toContain('origin')
    expect(html).toContain('https://example.com/acme.git')
    expect(html).toMatch(/<button[^>]*>Remove project<\/button>/)
  })

  it('offers to initialize or adopt Git while Version_Control is off', () => {
    const html = settings(project({ versionControl: false }), null)
    expect(html).toContain('Initialize Git')
    expect(html).toContain('Adopt existing repo')
    expect(html).not.toContain('Turn off Git')
    expect(html).toContain('Turn on version control to use a Remote.')
  })
})

describe('Git tab (R3.7)', () => {
  const panel = (git: GitPanelData) => render(createElement(GitPanel, { projectId: 'p1' }), { [`${API}/git`]: git })

  it('groups branches, working tree, and Remote into panels', () => {
    const html = panel(gitData())
    expect(html).toContain('data-slot="git-branches-panel"')
    expect(html).toContain('data-slot="git-working-tree-panel"')
    expect(html).toContain('data-slot="git-remote-panel"')
  })

  it('shows Fetch, Pull, and Push only with a Remote', () => {
    const none = panel(gitData())
    expect(none).toContain('This project has no Remote.')
    for (const action of ['Fetch', 'Pull', 'Push']) expect(none).not.toMatch(new RegExp(`>${action}</button>`))

    const withRemote = panel(
      gitData({ remotes: [{ name: 'origin', fetchUrl: 'https://example.com/acme.git', pushUrl: null }], hasRemote: true }),
    )
    expect(withRemote).toContain('https://example.com/acme.git')
    for (const action of ['Fetch', 'Pull', 'Push']) expect(withRemote).toMatch(new RegExp(`>${action}</button>`))
  })
})

describe('User stories tab', () => {
  it('lists the stories with a create form', () => {
    const html = render(createElement(StoriesPanel, { projectId: 'p1' }), {
      [`${API}/stories`]: { stories: [{ id: 'US-1', title: 'Login page', startStageId: 's1', changeList: ['ApexClass:Helper'] }] },
      [`${API}/pipeline`]: { pipeline: null, board: null },
      '/api/environments': { environments: [] },
    })
    expect(html).toContain('aria-label="Create user story"')
    expect(html).toContain('US-1')
    expect(html).toContain('Login page')
    expect(html).toContain('ApexClass:Helper')
  })
})
