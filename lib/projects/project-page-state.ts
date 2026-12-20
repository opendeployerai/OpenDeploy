/**
 * The Project_Page address state: the selected tab and the selected file (R3.5).
 *
 * The query string is `?tab=<files|changes|stories|pipeline|git|settings>&path=<root-relative file>`.
 * An unknown or missing tab parses to `files`. A missing or empty path parses to `null`.
 */

/** Every tab, in display order (R3.5). */
export const PROJECT_TABS = ['files', 'changes', 'stories', 'pipeline', 'git', 'settings'] as const

export type ProjectTab = (typeof PROJECT_TABS)[number]

export const DEFAULT_PROJECT_TAB: ProjectTab = 'files'

/** Tabs that need Version_Control; they are hidden while it is off (R3.5). */
export const VERSION_CONTROL_TABS: readonly ProjectTab[] = ['stories', 'pipeline', 'git']

export const PROJECT_TAB_LABELS: Record<ProjectTab, string> = {
  changes: 'Local changes',
  files: 'Files',
  git: 'Git',
  stories: 'User stories',
  pipeline: 'Pipeline',
  settings: 'Settings',
}

export type ProjectPageState = {
  tab: ProjectTab
  /** A root-relative file path, or `null` when no file is selected. Never the empty string. */
  path: string | null
}

/** Search params as Next.js passes them to a page, or as `URLSearchParams`, or a raw query string. */
export type ProjectPageSearch =
  | string
  | URLSearchParams
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>

function isProjectTab(value: unknown): value is ProjectTab {
  return typeof value === 'string' && (PROJECT_TABS as readonly string[]).includes(value)
}

function readParam(search: ProjectPageSearch, name: string): string | null {
  if (typeof search === 'string') return new URLSearchParams(search).get(name)
  if (typeof (search as { get?: unknown }).get === 'function') {
    return (search as { get(name: string): string | null }).get(name)
  }
  const value = (search as Record<string, string | string[] | undefined>)[name]
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

function parse(search: ProjectPageSearch): ProjectPageState {
  const tab = readParam(search, 'tab')
  const path = readParam(search, 'path')
  return {
    tab: isProjectTab(tab) ? tab : DEFAULT_PROJECT_TAB,
    path: path ? path : null,
  }
}

/** Returns the query string with its leading `?`, or `''` for the default state. */
function serialize(state: ProjectPageState): string {
  const params = new URLSearchParams()
  if (state.tab !== DEFAULT_PROJECT_TAB) params.set('tab', state.tab)
  if (state.path) params.set('path', state.path)
  const query = params.toString()
  return query ? `?${query}` : ''
}

export const projectPageState = { parse, serialize }

/** The tabs shown for a project, in display order (R3.5). */
export function visibleProjectTabs(versionControl: boolean): ProjectTab[] {
  return PROJECT_TABS.filter((tab) => versionControl || !VERSION_CONTROL_TABS.includes(tab))
}

/** The tab to show: the requested one, or the default tab when it is hidden for this project. */
export function effectiveProjectTab(tab: ProjectTab, versionControl: boolean): ProjectTab {
  return visibleProjectTabs(versionControl).includes(tab) ? tab : DEFAULT_PROJECT_TAB
}
