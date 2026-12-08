import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { LocalProjectView } from '@/lib/projects/registry'
import { ProjectsList } from './projects-screen'

const project = (over: Partial<LocalProjectView>): LocalProjectView => ({
  id: 'p1',
  mode: 'sample',
  label: 'Core',
  root: 'C:\\work\\core',
  defaultPackageDir: 'force-app',
  versionControl: false,
  createdAt: '2025-01-01T00:00:00.000Z',
  availability: { available: true },
  ...over,
})

function render(props: Partial<Parameters<typeof ProjectsList>[0]>) {
  return renderToStaticMarkup(
    createElement(ProjectsList, {
      projects: null,
      isLoading: false,
      error: null,
      onChanged: () => {},
      onRemove: () => {},
      ...props,
    }),
  )
}

describe('ProjectsList', () => {
  it('shows a loading message while projects load', () => {
    expect(render({ isLoading: true })).toContain('Loading projects')
  })

  it('shows an alert when loading failed', () => {
    const html = render({ error: 'Could not load projects.' })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Could not load projects.')
  })

  it('shows the empty state', () => {
    expect(render({ projects: [] })).toContain('No projects yet')
  })

  it('shows label, root, default package directory, and badges (R1.6, R12.3)', () => {
    const html = render({ projects: [project({ versionControl: true })] })
    expect(html).toContain('Core')
    expect(html).toContain('C:\\work\\core')
    expect(html).toContain('force-app')
    expect(html).toContain('Available')
    expect(html).toContain('Version control on')
    expect(html).toContain('Turn off version control for Core')
  })

  it('flags an unavailable project and disables Git enabling (R1.7)', () => {
    const html = render({ projects: [project({ availability: { available: false, reason: 'missing_root' } })] })
    expect(html).toContain('Unavailable')
    expect(html).toContain('cannot be found')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Initialize Git for Core"/)
  })

  it('offers init and adopt when Version_Control is off', () => {
    const html = render({ projects: [project({})] })
    expect(html).toContain('Version control off')
    expect(html).toContain('Initialize Git for Core')
    expect(html).toContain('Adopt existing Git repository for Core')
  })
})
