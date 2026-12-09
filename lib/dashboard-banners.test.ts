import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { selectDashboardBanners } from './dashboard-banners'

describe('selectDashboardBanners', () => {
  it('shows nothing in cli mode with the CLI installed and Environments saved', () => {
    expect(selectDashboardBanners({ orgSource: 'cli', cliInstalled: true, environmentCount: 2 })).toEqual([])
  })

  it('shows the CLI banner in cli mode when the CLI is missing (Req 4.8)', () => {
    expect(selectDashboardBanners({ orgSource: 'cli', cliInstalled: false, environmentCount: 1 })).toEqual([
      'cli_not_installed',
    ])
  })

  it('shows the sample banner in sample mode and never the CLI banner (Req 5.6)', () => {
    expect(selectDashboardBanners({ orgSource: 'sample', cliInstalled: false, environmentCount: 3 })).toEqual([
      'sample_data',
    ])
  })

  it('adds the Git-required banner only in sample mode when Git is missing (R16.5)', () => {
    expect(
      selectDashboardBanners({ orgSource: 'sample', cliInstalled: true, environmentCount: 1, gitInstalled: false }),
    ).toEqual(['sample_data', 'sample_git_required'])
    expect(
      selectDashboardBanners({ orgSource: 'sample', cliInstalled: true, environmentCount: 1, gitInstalled: true }),
    ).toEqual(['sample_data'])
    expect(
      selectDashboardBanners({ orgSource: 'cli', cliInstalled: true, environmentCount: 1, gitInstalled: false }),
    ).toEqual([])
  })

  it('links to environment settings when no Environments are saved', () => {
    expect(selectDashboardBanners({ orgSource: 'cli', cliInstalled: false, environmentCount: 0 })).toEqual([
      'cli_not_installed',
      'no_environments',
    ])
    expect(selectDashboardBanners({ orgSource: 'sample', cliInstalled: true, environmentCount: 0 })).toEqual([
      'sample_data',
      'no_environments',
    ])
  })

  it('shows the pending approvals banner only while a request is pending (R25.1)', () => {
    expect(
      selectDashboardBanners({ orgSource: 'cli', cliInstalled: false, environmentCount: 1, pendingApprovals: 2 }),
    ).toEqual(['cli_not_installed', 'pending_approvals'])
    expect(
      selectDashboardBanners({ orgSource: 'cli', cliInstalled: true, environmentCount: 1, pendingApprovals: 0 }),
    ).toEqual([])
    expect(selectDashboardBanners({ orgSource: 'cli', cliInstalled: true, environmentCount: 1 })).toEqual([])
  })

  it('follows the rules for every input', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('cli' as const, 'sample' as const),
        fc.boolean(),
        fc.nat({ max: 20 }),
        (orgSource, cliInstalled, environmentCount) => {
          const banners = selectDashboardBanners({ orgSource, cliInstalled, environmentCount })
          expect(banners.includes('cli_not_installed')).toBe(orgSource === 'cli' && !cliInstalled)
          expect(banners.includes('sample_data')).toBe(orgSource === 'sample')
          expect(banners.includes('no_environments')).toBe(environmentCount === 0)
        },
      ),
    )
  })
})
