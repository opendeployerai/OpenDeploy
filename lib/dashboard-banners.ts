/**
 * Which notices the dashboard shows above the pipeline (Req 4.8, 5.6).
 * Pure, so the rules can be tested without the CLI or storage.
 */

import type { OrgSourceMode } from './storage'

export type DashboardBanner = 'cli_not_installed' | 'sample_data' | 'sample_git_required' | 'no_environments'

export type DashboardBannerInput = {
  /** Whether Git was found. Only consulted in `sample` mode (R16.5). Defaults to true. */
  gitInstalled?: boolean
  orgSource: OrgSourceMode
  /** Whether the Salesforce CLI executable was found. Only consulted in `cli` mode. */
  cliInstalled: boolean
  /** Active (not removed) Environments saved for the current mode. */
  environmentCount: number
}

/** The banners to show, most important first. */
export function selectDashboardBanners(input: DashboardBannerInput): DashboardBanner[] {
  const banners: DashboardBanner[] = []
  if (input.orgSource === 'cli' && !input.cliInstalled) banners.push('cli_not_installed')
  if (input.orgSource === 'sample') banners.push('sample_data')
  if (input.orgSource === 'sample' && input.gitInstalled === false) banners.push('sample_git_required')
  if (input.environmentCount === 0) banners.push('no_environments')
  return banners
}
