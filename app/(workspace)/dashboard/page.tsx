import { connection } from 'next/server'

import { AgentAccessLink } from '@/components/agent-access-link'
import { ApprovalsLink } from '@/components/approvals-link'
import { AskAiButton } from '@/components/assistant-panel'
import { BrandLogo } from '@/components/brand-logo'
import { DataLink } from '@/components/data-link'
import { DashboardBanners } from '@/components/dashboard-banners'
import { DeploymentConsole } from '@/components/deployment-console'
import { OrgsLink } from '@/components/orgs-link'
import { ProjectsLink } from '@/components/projects-link'
import { SettingsLink } from '@/components/settings-link'
import { listApprovals } from '@/lib/api/approvals'
import { getConfig } from '@/lib/config'
import { selectDashboardBanners } from '@/lib/dashboard-banners'
import { getGitLocation } from '@/lib/git/locate'
import { getSfLocation } from '@/lib/salesforce/cli-locate'
import { CLI_INSTALL_URL } from '@/lib/salesforce/cli-runner'
import { getStorage } from '@/lib/storage'
import { getMcpServices } from '@/mcp/services'

export default async function DashboardPage() {
  // Saved Environments change at runtime, so render on every request.
  await connection()

  const { orgSource } = getConfig()
  // getSfLocation only looks up the executable path (cached); it never starts the CLI.
  const cliInstalled = orgSource === 'cli' ? getSfLocation() !== null : true
  const environmentCount = (await getStorage().environments.list()).filter(
    (env) => env.mode === orgSource && env.removedAt === null,
  ).length
  const gitInstalled = orgSource === 'sample' ? getGitLocation() !== null : true
  // Pending Approval_Requests of this mode (R25.1). A failure here never blocks the dashboard.
  const pendingApprovals = await (async () =>
    (await listApprovals(getStorage(), getMcpServices().approvals, orgSource, ['pending'])).length)().catch(() => 0)
  const banners = selectDashboardBanners({ orgSource, cliInstalled, environmentCount, gitInstalled, pendingApprovals })

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-6xl flex-col gap-12 px-6 py-12 md:px-10">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">
            <BrandLogo />
          </h1>
          <p className="text-sm text-muted-foreground">
            Promote changes through environments, one deployment at a time.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <ProjectsLink />
          <OrgsLink />
          <DataLink />
          <SettingsLink />
          <AgentAccessLink />
          <ApprovalsLink />
          <AskAiButton />
        </div>
      </header>
      <DashboardBanners banners={banners} installUrl={CLI_INSTALL_URL} pendingApprovals={pendingApprovals} />
      <DeploymentConsole />
    </main>
  )
}
