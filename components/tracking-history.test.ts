// Component tests for org history tracking and version history
// (pipeline-project-ux-and-org-tracking R8.1, R8.3, R8.4, R11.4, R11.5, R12.1 to R12.4).
// Rendered to HTML strings in Node with SWR fallback data, as in change-selection-screen.test.ts.
// The dialog primitives are replaced by inline elements because their portals render nothing
// on the server; `data-dialog-open` records whether a dialog is open.
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { changeIdSegment, type ChangeListingResponse } from '@/lib/changes/selection-view'
import type { MetadataSourceResponse, SourceChange } from '@/lib/deployment-types'
import type { DeploymentResource } from '@/lib/deployments/view'
import {
  CURRENT_VERSION,
  historyEndpoint,
  originLabel,
  trackingEndpoint,
  versionEndpoint,
  versionLabel,
  type HistoryResponse,
} from '@/lib/org-history/comparison-view'
import type { HistoryVersion, SyncRecord, TrackingStatus } from '@/lib/org-history/tracker'
import { TRACKABLE_TYPES } from '@/lib/org-history/tracking-view'
import type { ChangeComparison, ComparisonOrigins } from '@/lib/salesforce/compare'
import type { OrgSourceMode } from '@/lib/storage/types'
import { AssistantPanelProvider } from './assistant-panel'
import {
  CompareLiveButton,
  OriginChips,
  PickedVersionDiff,
  SideVersionPickers,
  TrackComponentOffer,
  VersionHistoryPanel,
  type SideVersions,
} from './comparison-history'
import { DeploymentReviewScreen } from './deployment-review-screen'
import {
  EnvironmentTrackingSheet,
  TrackingPanel,
  TrackingSelectionEditor,
  TrackingSummary,
  TrackingSyncList,
} from './environment-tracking-sheet'
import { MetadataSourceDialog, NO_VERSION_HISTORY_NOTICE } from './metadata-source-dialog'
import { addToTrackingSelection, describeTrackResult, TrackSelectedButton } from './track-selected-button'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))

vi.mock('@/components/ui/dialog', async () => {
  const react = await import('react')
  const h = react.createElement
  type Props = { children?: ReactNode; open?: boolean }
  const pass = ({ children }: Props) => h(react.Fragment, null, children)
  return {
    Dialog: ({ open, children }: Props) => h('div', { 'data-dialog-open': String(Boolean(open)) }, children),
    DialogContent: ({ children }: Props) => h('div', { role: 'dialog' }, children),
    DialogHeader: pass,
    DialogFooter: pass,
    DialogTitle: ({ children }: Props) => h('h2', null, children),
    DialogDescription: ({ children }: Props) => h('p', null, children),
    DialogClose: ({ children }: Props) => h('button', { type: 'button' }, children),
  }
})

/* --------------------------------------------------------------- helpers */

function render(element: ReturnType<typeof createElement>, fallback: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(SWRConfig, { value: { provider: () => new Map(), fallback } }, element),
  )
}

/**
 * Renders with `data` already fetched into the SWR cache. A component that
 * also checks `isLoading` needs this: on a first render SWR reports fallback
 * data as still loading, because it will revalidate it.
 */
function renderCached(element: ReturnType<typeof createElement>, data: Record<string, unknown>): string {
  const cache = new Map(
    Object.entries(data).map(([key, value]) => [key, { data: value, isLoading: false, isValidating: false }]),
  )
  return renderToStaticMarkup(createElement(SWRConfig, { value: { provider: () => cache } }, element))
}

type ButtonView = { attrs: string; text: string }

function buttonsIn(html: string): ButtonView[] {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    attrs: m[1],
    text: m[2].replace(/<[^>]+>/g, '').trim(),
  }))
}

/** The only button whose text is `text`. */
function button(html: string, text: string): ButtonView {
  const found = buttonsIn(html).filter((b) => b.text === text)
  expect(found, `buttons named "${text}"`).toHaveLength(1)
  return found[0]
}

const isDisabled = (b: ButtonView) => /\sdisabled=""/.test(b.attrs)

/** Text with tags removed, for checking sentences that span elements. */
const textOf = (html: string) => html.replace(/<[^>]+>/g, '')

/* -------------------------------------------------------------- fixtures */

const SYNCED = '2026-03-04T10:42:00.000Z'

function sync(over: Partial<SyncRecord> = {}): SyncRecord {
  return {
    id: 's1',
    envId: 'src',
    kind: 'scheduled',
    status: 'succeeded',
    changedCount: 3,
    deletedCount: 1,
    unmappedSections: [],
    commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
    errorMessage: null,
    ownerId: null,
    startedAt: '2026-03-04T10:40:00.000Z',
    finishedAt: '2026-03-04T10:42:00.000Z',
    ...over,
  }
}

function status(over: Partial<TrackingStatus> = {}): TrackingStatus {
  return {
    envId: 'src',
    enabled: true,
    intervalMinutes: 15,
    selection: { all: false, types: ['ApexClass'], components: ['Flow:Onboarding'] },
    lastCheckAt: null,
    syncPoint: { auditAt: SYNCED, syncedAt: SYNCED },
    componentCount: 12,
    running: null,
    recentSyncs: [sync()],
    ...over,
  }
}

const listing: ChangeListingResponse = {
  tracking: false,
  windowDays: 30,
  fetchedAt: '2026-03-04T10:00:00.000Z',
  changes: [
    { id: 'ApexClass:AccountService', type: 'ApexClass', name: 'AccountService', modifiedBy: 'Ada', lastModified: SYNCED, kind: 'changed' },
    { id: 'Flow:Onboarding', type: 'Flow', name: 'Onboarding', modifiedBy: 'Ada', lastModified: SYNCED, kind: 'changed' },
    { id: 'ApexClass:Retired', type: 'ApexClass', name: 'Retired', modifiedBy: 'Ada', lastModified: SYNCED, kind: 'deleted' },
  ],
} as ChangeListingResponse

function version(commit: string, over: Partial<HistoryVersion> = {}): HistoryVersion {
  return {
    commit,
    committedAt: '2026-03-03T09:00:00.000Z',
    subject: 'Sync',
    users: ['ada@example.com'],
    files: ['classes/AccountService.cls'],
    ...over,
  }
}

const NEWER = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const OLDER = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const CHANGE_ID = 'ApexClass:AccountService'
const HISTORY_ORIGIN = { kind: 'history', syncedAt: SYNCED } as const

function comparison(origins: ComparisonOrigins, changeId = CHANGE_ID): ChangeComparison {
  return {
    changeId,
    type: 'ApexClass',
    fullName: changeId.split(':')[1],
    origins,
    status: 'modified',
    files: [
      {
        path: 'classes/AccountService.cls',
        status: 'modified',
        lines: [
          { kind: 'removed', text: 'old body' },
          { kind: 'added', text: 'new body' },
        ],
      },
    ],
  } as ChangeComparison
}

/* ------------------------------------------------------- tracking sheet */

describe('TrackingSyncList', () => {
  it('says when there are no syncs', () => {
    expect(render(createElement(TrackingSyncList, { syncs: [] }))).toContain('No syncs yet.')
  })

  it('lists each sync with its kind, result, counts, commit, error, and unmapped sections (R9.9, R13.4)', () => {
    const html = render(
      createElement(TrackingSyncList, {
        syncs: [
          sync({ id: 's2', kind: 'manual', unmappedSections: ['Custom Thing', 'Other Setup'] }),
          sync({ id: 's1', kind: 'full', status: 'failed', commitSha: null, changedCount: 0, deletedCount: 0, errorMessage: 'Retrieve timed out' }),
        ],
      }),
    )
    expect(html).toContain('aria-label="Recent syncs"')
    expect(html.indexOf('Sync now')).toBeLessThan(html.indexOf('Full resync'))
    expect(html).toContain('data-sync-status="succeeded"')
    expect(html).toContain('data-sync-status="failed"')
    expect(html).toContain('3 components changed · 1 deleted')
    expect(html).toContain('>abcdef1<')
    expect(html).toContain('Retrieve timed out')
    expect(html).toContain('Unmapped audit sections (every tracked type was checked): Custom Thing, Other Setup')
    expect(html).toContain('No changes')
  })
})

describe('TrackingSelectionEditor (R8.2, R8.3)', () => {
  const editor = (props: Partial<Parameters<typeof TrackingSelectionEditor>[0]>) =>
    render(
      createElement(TrackingSelectionEditor, {
        selection: { all: false, types: ['ApexClass'], components: ['Flow:Onboarding'] },
        onChange: () => {},
        listing,
        listingError: null,
        ...props,
      }),
    )

  it('shows the explicit "All supported metadata" checkbox unchecked with the count it would cover', () => {
    const html = editor({})
    expect(html).toMatch(/<input[^>]*type="checkbox"(?![^>]*checked)[^>]*\/?>All supported metadata/)
    // The deleted change is not counted or offered in the picker.
    expect(html).toContain('Covers 2 components in the current change list (recently modified in the last 30 days).')
    expect(html).not.toContain('title="ApexClass:Retired"')
  })

  it('presses the chips of the selected types and lists selected components with a remove button', () => {
    const html = editor({})
    const chips = buttonsIn(html).filter((b) => TRACKABLE_TYPES.includes(b.text))
    expect(chips).toHaveLength(TRACKABLE_TYPES.length)
    expect(chips.filter((b) => b.attrs.includes('aria-pressed="true"')).map((b) => b.text)).toEqual(['ApexClass'])
    expect(html).toContain('aria-label="Stop tracking Flow:Onboarding"')
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""[^>]*\/?><span[^>]*title="Flow:Onboarding"/)
  })

  it('with "All supported metadata" on, presses and disables every type chip', () => {
    const html = editor({ selection: { all: true, types: [], components: [] } })
    expect(html).toContain('All supported types are tracked.')
    expect(html).toContain('No individual components selected.')
    const chips = buttonsIn(html).filter((b) => TRACKABLE_TYPES.includes(b.text))
    expect(chips.every((b) => b.attrs.includes('aria-pressed="true"') && isDisabled(b))).toBe(true)
  })

  it('reports a listing that is loading or failed instead of a count', () => {
    expect(editor({ listing: null })).toContain('Counting components…')
    const failed = editor({ listing: null, listingError: 'The org is disconnected.' })
    expect(failed).toContain('The number of components could not be counted.')
    expect(failed).toMatch(/role="alert"[^>]*>The org is disconnected\./)
  })
})

describe('TrackingSummary', () => {
  it('shows the last Sync time, the history size, and the selection', () => {
    const text = textOf(render(createElement(TrackingSummary, { tracking: status() })))
    expect(text).toMatch(/^Last synced .+ · 12 components in history · 1 type and 1 component$/)
  })

  it('shows a running Sync and a status that has never synced', () => {
    const running = textOf(render(createElement(TrackingSummary, { tracking: status({ running: sync({ kind: 'full', status: 'running' }) }) })))
    expect(running).toMatch(/^Full resync running since /)
    const never = textOf(
      render(createElement(TrackingSummary, { tracking: status({ syncPoint: null, componentCount: 1, selection: { all: true, types: [], components: [] } }) })),
    )
    expect(never).toBe('Not synced yet · 1 component in history · All supported metadata')
  })
})

describe('TrackingPanel (R8.1, R9.8)', () => {
  const env = { id: 'src', label: 'Dev' }
  const panel = (tracking?: TrackingStatus) =>
    render(createElement(TrackingPanel, { environment: env }), {
      ...(tracking ? { [trackingEndpoint('src')]: { tracking } } : {}),
      '/api/environments/src/changes': listing,
    })

  /** The confirmation dialog's markup, and the markup outside it. */
  function split(html: string): { outside: string; dialog: string; open: string } {
    const match = /<div data-dialog-open="(true|false)">([\s\S]*)<\/div><\/div>$/.exec(html)
    expect(match).not.toBeNull()
    return { outside: html.slice(0, match!.index), dialog: match![2], open: match![1] }
  }

  it('waits for the tracking status', () => {
    expect(panel()).toContain('Loading tracking settings…')
  })

  it('shows tracking on with its interval, editor, summary, and enabled Sync actions', () => {
    const html = panel(status())
    const { outside } = split(html)
    expect(outside).toMatch(/role="switch"[^>]*aria-checked="true"/)
    expect(outside).toContain('value="15"')
    expect(outside).toContain('From 5 to 1,440 minutes.')
    expect(outside).toContain('All supported metadata')
    expect(outside).toContain('Covers 2 components')
    expect(textOf(outside)).toContain('12 components in history')
    expect(isDisabled(button(outside, 'Sync now'))).toBe(false)
    expect(isDisabled(button(outside, 'Full resync'))).toBe(false)
    expect(isDisabled(button(outside, 'Delete history'))).toBe(false)
    // Save is off until the draft differs from the saved settings.
    expect(isDisabled(button(outside, 'Save'))).toBe(true)
    expect(outside).not.toContain('Turn tracking on and save')
  })

  it('keeps the history of an Environment whose tracking is off, and cannot sync it (R8.7, R8.8)', () => {
    const { outside } = split(panel(status({ enabled: false })))
    expect(outside).toMatch(/role="switch"[^>]*aria-checked="false"/)
    expect(outside).toContain('Tracking is off. The history is kept until you delete it.')
    expect(outside).toContain('Turn tracking on and save to sync this environment.')
    expect(isDisabled(button(outside, 'Sync now'))).toBe(true)
    expect(isDisabled(button(outside, 'Full resync'))).toBe(true)
    expect(isDisabled(button(outside, 'Delete history'))).toBe(false)
  })

  it('cannot delete history that does not exist or while a Sync runs', () => {
    const none = split(panel(status({ syncPoint: null, componentCount: 0, recentSyncs: [] }))).outside
    expect(isDisabled(button(none, 'Delete history'))).toBe(true)
    const running = split(panel(status({ running: sync({ status: 'running' }) }))).outside
    expect(isDisabled(button(running, 'Delete history'))).toBe(true)
    expect(isDisabled(button(running, 'Sync now'))).toBe(true)
  })

  it('asks for confirmation before deleting the history (R9.8)', () => {
    const { dialog, open } = split(panel(status()))
    expect(open).toBe('false')
    const text = textOf(dialog)
    expect(text).toContain('Delete the history of Dev?')
    expect(text).toContain('deletes this environment’s history branch, its sync point, and its sync records')
    expect(text).toContain('and the next sync retrieves every tracked component again.')
    expect(buttonsIn(dialog).map((b) => b.text)).toEqual(['Cancel', 'Delete history'])

    const off = textOf(split(panel(status({ enabled: false }))).dialog)
    expect(off).toContain('The tracking settings are kept.')
    expect(off).not.toContain('next sync')
  })

  it('renders inside the sheet titled with the Environment', () => {
    const html = render(createElement(EnvironmentTrackingSheet, { environment: env, onClose: () => {} }), {
      [trackingEndpoint('src')]: { tracking: status() },
      '/api/environments/src/changes': listing,
    })
    expect(html).toContain('Tracking · Dev')
    expect(html).toContain('Track this environment')
  })
})

/* ---------------------------------------------------- track selected (R8.4) */

describe('TrackSelectedButton (R8.4)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is enabled only with a selection', () => {
    const props = { envId: 'src', envLabel: 'Dev' }
    const on = button(render(createElement(TrackSelectedButton, { ...props, ids: ['ApexClass:A'] })), 'Track selected')
    expect(isDisabled(on)).toBe(false)
    expect(on.attrs).toContain('title="Keep a version history of the selected components in Dev"')
    expect(isDisabled(button(render(createElement(TrackSelectedButton, { ...props, ids: [] })), 'Track selected'))).toBe(true)
    expect(isDisabled(button(render(createElement(TrackSelectedButton, { ...props, ids: ['ApexClass:A'], disabled: true })), 'Track selected'))).toBe(true)
  })

  it('adds the uncovered ids and keeps the switch and interval as they are', async () => {
    const saved = status({ enabled: false, intervalMinutes: 30 })
    const requests: { url: string; method: string; body: unknown }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : null
      requests.push({ url, method: init.method ?? 'GET', body })
      const tracking = body ? { ...saved, selection: body.selection } : saved
      return new Response(JSON.stringify({ tracking }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    // ApexClass:A is covered by the ApexClass type, Flow:Onboarding is already selected,
    // and Layout is not a supported type (R8.5).
    const result = await addToTrackingSelection('src', ['ApexClass:A', 'Flow:Onboarding', 'Layout:Account-Layout', 'PermissionSet:Sales'])
    expect(result.added).toEqual(['PermissionSet:Sales'])
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /api/environments/src/tracking', 'PUT /api/environments/src/tracking'])
    expect(requests[1].body).toEqual({
      enabled: false,
      intervalMinutes: 30,
      selection: { all: false, types: ['ApexClass'], components: ['Flow:Onboarding', 'PermissionSet:Sales'] },
    })
    expect(describeTrackResult(result, 'Dev')).toBe(
      'Added 1 component to tracking for Dev. Tracking is off; turn it on in environment settings.',
    )

    requests.length = 0
    const none = await addToTrackingSelection('src', ['ApexClass:A'])
    expect(none.added).toEqual([])
    expect(requests.map((r) => r.method)).toEqual(['GET'])
    expect(describeTrackResult({ added: [], tracking: status() }, 'Dev')).toBe('The selected components are already tracked for Dev.')
  })
})

/* ---------------------------------------------------- comparison history */

describe('OriginChips (R11.4)', () => {
  it('labels each side with its origin and data-origin', () => {
    const html = render(
      createElement(OriginChips, {
        origins: { source: HISTORY_ORIGIN, target: { kind: 'live', reason: 'the audit check timed out' } },
        sourceLabel: 'Dev',
        targetLabel: 'Prod',
      }),
    )
    expect(html).toContain('aria-label="Where each side came from"')
    const chips = [...html.matchAll(/<span[^>]*data-origin="(\w+)"[^>]*>([\s\S]*?)<\/span><\/li>/g)].map((m) => [m[1], textOf(m[2])])
    expect(chips).toEqual([
      ['history', `Dev:${originLabel(HISTORY_ORIGIN)}`],
      ['live', 'Prod:Live(the audit check timed out)'],
    ])
    expect(originLabel(HISTORY_ORIGIN)).toMatch(/^History · synced /)
    expect(html).toContain('title="Retrieved from the org. Tracked history was not used: the audit check timed out"')
  })

  it('labels project files', () => {
    const html = render(
      createElement(OriginChips, { origins: { source: { kind: 'project' }, target: { kind: 'live' } }, sourceLabel: 'Acme', targetLabel: 'Prod' }),
    )
    expect(html).toContain('data-origin="project"')
    expect(textOf(html)).toContain('Acme:Project files')
  })
})

describe('CompareLiveButton (R11.5)', () => {
  it('offers "Compare live", and "Use tracked history" with a notice while live', () => {
    const off = render(createElement(CompareLiveButton, { live: false, onLiveChange: () => {} }))
    expect(isDisabled(button(off, 'Compare live'))).toBe(false)
    expect(off).not.toContain('Tracked history is ignored.')
    const on = render(createElement(CompareLiveButton, { live: true, onLiveChange: () => {}, disabled: true }))
    expect(isDisabled(button(on, 'Use tracked history'))).toBe(true)
    expect(on).toContain('Retrieved from both orgs. Tracked history is ignored.')
  })
})

function sideVersions(history: HistoryResponse | undefined, picked = CURRENT_VERSION): SideVersions {
  return { history, version: picked, setVersion: () => {} }
}

describe('SideVersionPickers (R12.3)', () => {
  const tracked: HistoryResponse = { changeId: CHANGE_ID, tracked: true, versions: [version(NEWER), version(OLDER)] }
  const untracked: HistoryResponse = { changeId: CHANGE_ID, tracked: false, versions: [] }
  const pickers = (source: SideVersions, target: SideVersions, sourceEnv: string | null = 'src') =>
    render(
      createElement(SideVersionPickers, {
        changeId: CHANGE_ID,
        source: { envId: sourceEnv, label: 'Dev' },
        target: { envId: 'tgt', label: 'Prod' },
        sourceVersions: source,
        targetVersions: target,
      }),
    )

  it('offers a version select for each tracked side in the "Compare against an earlier version" group', () => {
    const html = pickers(sideVersions(tracked), sideVersions(tracked))
    expect(html).toContain('role="group" aria-label="Compare against an earlier version"')
    expect(html).toContain('>Prod version</label>')
    expect(html).toContain('>Dev version</label>')
    expect(html.indexOf('Prod version')).toBeLessThan(html.indexOf('Dev version'))
    expect(html).toContain('<option value="current" selected="">Current comparison</option>')
    expect(html).toContain(`<option value="${NEWER}">1111111 · ${versionLabel(version(NEWER))}</option>`)
    expect(html).toContain(`<option value="${OLDER}">2222222 · `)
  })

  it('leaves out untracked sides, sides without versions, and project files', () => {
    const one = pickers(sideVersions(tracked), sideVersions(untracked))
    expect(one).toContain('>Dev version</label>')
    expect(one).not.toContain('Prod version')
    expect(pickers(sideVersions(untracked), sideVersions({ ...tracked, versions: [] }))).toBe('')
    expect(pickers(sideVersions(tracked), sideVersions(undefined), null)).toBe('')
  })
})

describe('PickedVersionDiff (R12.2, R12.3)', () => {
  it('compares an earlier target version with the current source side', () => {
    const html = render(
      createElement(PickedVersionDiff, {
        changeId: CHANGE_ID,
        comparison: comparison({ source: HISTORY_ORIGIN, target: HISTORY_ORIGIN }),
        source: { envId: 'src', label: 'Dev' },
        target: { envId: 'tgt', label: 'Prod' },
        sourceVersions: sideVersions(undefined),
        targetVersions: sideVersions({ changeId: CHANGE_ID, tracked: true, versions: [version(OLDER)] }, OLDER),
      }),
      {
        [versionEndpoint('tgt', CHANGE_ID, OLDER)]: {
          changeId: CHANGE_ID,
          commit: OLDER,
          files: [{ path: 'classes/AccountService.cls', content: 'older body' }],
        },
      },
    )
    expect(html).toContain('aria-label="classes/AccountService.cls"')
    expect(html).toContain('(modified)')
    expect(html).toContain('Prod (version 2222222)')
    expect(html).toContain('Dev (current)')
    expect(html).toContain('older body')
    expect(html).toContain('new body')
    expect(html).not.toContain('old body<')
  })

  it('waits for the chosen version', () => {
    const html = render(
      createElement(PickedVersionDiff, {
        changeId: CHANGE_ID,
        comparison: comparison({ source: HISTORY_ORIGIN, target: HISTORY_ORIGIN }),
        source: { envId: 'src', label: 'Dev' },
        target: { envId: 'tgt', label: 'Prod' },
        sourceVersions: sideVersions(undefined, NEWER),
        targetVersions: sideVersions(undefined),
      }),
    )
    expect(html).toContain('Loading the chosen version…')
  })
})

describe('VersionHistoryPanel (R12.1, R12.4)', () => {
  const panel = (history?: HistoryResponse, tracking?: TrackingStatus) =>
    renderCached(createElement(VersionHistoryPanel, { envId: 'src', envLabel: 'Dev', changeId: CHANGE_ID }), {
      ...(history ? { [historyEndpoint('src', CHANGE_ID)]: history } : {}),
      ...(tracking ? { [trackingEndpoint('src')]: { tracking } } : {}),
    })

  it('lists each version with a checkbox, its time and users, and the changed files', () => {
    const html = panel({
      changeId: CHANGE_ID,
      tracked: true,
      versions: [version(NEWER, { users: ['ada@example.com', 'bo@example.com'] }), version(OLDER, { users: [] })],
    })
    expect(html).toContain('Select two versions to see what changed between them.')
    expect(html).toContain('aria-label="Versions in Dev"')
    for (const [commit, short] of [[NEWER, '1111111'], [OLDER, '2222222']]) {
      const id = `version-src-${commit}`
      expect(html).toMatch(new RegExp(`<input id="${id}" type="checkbox"`))
      const label = new RegExp(`<label for="${id}"[^>]*>([\\s\\S]*?)</label>`).exec(html)
      expect(label, short).not.toBeNull()
      expect(textOf(label![1])).toContain(short)
    }
    expect(html).toContain('ada@example.com, bo@example.com')
    expect(html).toContain('unknown user')
    expect(html).toContain('classes/AccountService.cls')
  })

  it('says when no version is recorded yet, and while loading', () => {
    expect(panel({ changeId: CHANGE_ID, tracked: true, versions: [] })).toContain(
      'No versions recorded yet. The next Sync of Dev records the first one.',
    )
    expect(panel()).toContain('Loading version history…')
  })

  it('offers to track an untracked component instead of a version list (R12.4)', () => {
    const html = panel({ changeId: CHANGE_ID, tracked: false, versions: [] }, status())
    expect(html).toContain('Version history is available after you track this component in Dev.')
    expect(isDisabled(button(html, 'Track this component'))).toBe(false)
    expect(html).not.toContain('Versions in Dev')
  })
})

describe('TrackComponentOffer (R12.4)', () => {
  const offer = (tracking?: TrackingStatus) =>
    render(createElement(TrackComponentOffer, { envId: 'src', envLabel: 'Dev', changeId: CHANGE_ID }), {
      ...(tracking ? { [trackingEndpoint('src')]: { tracking } } : {}),
    })

  it('says tracking turns on when it is off', () => {
    expect(textOf(offer(status({ enabled: false })))).toContain(
      'Version history is available after you track this component in Dev. Tracking is off for Dev; tracking this component turns it on.',
    )
    expect(textOf(offer(status()))).not.toContain('Tracking is off')
  })

  it('disables the button until the tracking settings load', () => {
    expect(isDisabled(button(offer(), 'Track this component'))).toBe(true)
  })
})

/* ------------------------------------------------------------ integration */

describe('MetadataSourceDialog with tracked history (R11.4, R11.5, R12.1, R12.3)', () => {
  const change: SourceChange = { id: CHANGE_ID, type: 'ApexClass', name: 'AccountService', modifiedBy: 'Ada', lastModified: SYNCED, kind: 'changed' }
  const sourceUrl = `/api/environments/src/changes/${changeIdSegment(CHANGE_ID)}/source?target=tgt`

  function dialog(response: MetadataSourceResponse, histories: { src: HistoryResponse; tgt: HistoryResponse }) {
    return render(
      createElement(MetadataSourceDialog, {
        change,
        source: 'src',
        target: 'tgt',
        sourceLabel: 'Dev',
        targetLabel: 'Prod',
        onClose: () => {},
      }),
      {
        [sourceUrl]: response,
        [historyEndpoint('src', CHANGE_ID)]: histories.src,
        [historyEndpoint('tgt', CHANGE_ID)]: histories.tgt,
      },
    )
  }

  it('shows origins, "Compare live", a picker for the tracked side, and both version history sections', () => {
    const html = dialog(
      { mode: 'cli', comparison: comparison({ source: HISTORY_ORIGIN, target: { kind: 'live' } }) },
      {
        src: { changeId: CHANGE_ID, tracked: true, versions: [version(NEWER), version(OLDER)] },
        tgt: { changeId: CHANGE_ID, tracked: false, versions: [] },
      },
    )
    expect(html).toContain('data-origin="history"')
    expect(html).toContain('data-origin="live"')
    expect(button(html, 'Compare live')).toBeDefined()
    expect(html).toContain('aria-label="Compare against an earlier version"')
    expect(html).toContain('>Dev version</label>')
    expect(html).not.toContain('Prod version')
    expect(html).not.toContain(NO_VERSION_HISTORY_NOTICE)
    expect(html).toContain('Left shows what Prod has now. Right shows what Dev has now.')
    expect(html).toContain('<summary class="cursor-pointer text-sm font-medium">Version history in Dev</summary>')
    expect(html).toContain('<summary class="cursor-pointer text-sm font-medium">Version history in Prod</summary>')
  })

  it('in cli mode without tracked history, shows live chips, the notice, and no "Compare live"', () => {
    const untracked: HistoryResponse = { changeId: CHANGE_ID, tracked: false, versions: [] }
    const html = dialog(
      { mode: 'cli', comparison: comparison({ source: { kind: 'live' }, target: { kind: 'live' } }) },
      { src: untracked, tgt: untracked },
    )
    expect(html.match(/data-origin="live"/g)).toHaveLength(2)
    expect(html).not.toContain('Compare live')
    expect(html).toContain(NO_VERSION_HISTORY_NOTICE)
    expect(html).not.toContain('Compare against an earlier version')
  })
})

describe('DeploymentReviewScreen with tracked history (R11.4, R11.5, R12.1)', () => {
  const changeIds = [CHANGE_ID, 'ApexClass:Billing']

  function deployment(over: Partial<DeploymentResource> = {}): DeploymentResource {
    return {
      id: 'd1',
      mode: 'cli',
      name: 'Release',
      source: { kind: 'org' },
      sourceEnvId: 'src',
      targetEnvId: 'tgt',
      sourceUsername: 'dev@example.com',
      targetUsername: 'prod@example.com',
      sourceLabel: 'Dev',
      targetLabel: 'Prod',
      targetOrgType: 'sandbox',
      status: 'draft',
      changes: changeIds.map((id) => ({ id, type: 'ApexClass', name: id.split(':')[1], modifiedBy: 'Ada', lastModified: SYNCED, kind: 'changed' as const })),
      selectionHash: 'h'.repeat(64),
      deployJobId: null,
      progress: null,
      errors: [],
      testFailures: [],
      failureMessage: null,
      validation: { status: 'none', jobId: null, testLevel: null, selectionHash: null, quickDeployEligible: false, errors: [], testFailures: [], finishedAt: null },
      createdAt: SYNCED,
      startedAt: null,
      finishedAt: null,
      lastPolledAt: null,
      steps: [],
      approval: null,
      displayStatus: 'draft',
      ...over,
    } as DeploymentResource
  }

  function screen(comparisons: ChangeComparison[], orgSource: OrgSourceMode = 'cli') {
    return render(
      createElement(AssistantPanelProvider, { assistantEnabled: false }, createElement(DeploymentReviewScreen, { deploymentId: 'd1', orgSource })),
      { '/api/deployments/d1': { deployment: deployment() }, '/api/deployments/d1/diff': { comparisons } },
    )
  }

  it('shows each Change’s origins, "Compare live", and a version history section', () => {
    const html = screen([
      comparison({ source: HISTORY_ORIGIN, target: HISTORY_ORIGIN }),
      comparison({ source: { kind: 'live', reason: 'not tracked' }, target: HISTORY_ORIGIN }, 'ApexClass:Billing'),
    ])
    expect(html.match(/data-origin="history"/g)).toHaveLength(3)
    expect(html.match(/data-origin="live"/g)).toHaveLength(1)
    expect(html.match(/aria-label="Where each side came from"/g)).toHaveLength(2)
    expect(button(html, 'Compare live')).toBeDefined()
    expect(html).not.toContain(NO_VERSION_HISTORY_NOTICE)
    expect(html.match(/<summary[^>]*>Version history<\/summary>/g)).toHaveLength(2)
  })

  it('without tracked history, shows live chips and the cli notice but no "Compare live"', () => {
    const live = { source: { kind: 'live' }, target: { kind: 'live' } } as const
    const html = screen([comparison(live), comparison(live, 'ApexClass:Billing')])
    expect(html.match(/data-origin="live"/g)).toHaveLength(4)
    expect(html).not.toContain('Compare live')
    expect(html).toContain(NO_VERSION_HISTORY_NOTICE)
  })
})
