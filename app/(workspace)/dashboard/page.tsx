import { connection } from 'next/server'

import { AskAiButton } from '@/components/assistant-panel'
import { DashboardBanners } from '@/components/dashboard-banners'
import { DeploymentConsole } from '@/components/deployment-console'
import { ProjectsLink } from '@/components/projects-link'
import { SettingsLink } from '@/components/settings-link'
import { getConfig } from '@/lib/config'
import { selectDashboardBanners } from '@/lib/dashboard-banners'
import { getGitLocation } from '@/lib/git/locate'
import { getSfLocation } from '@/lib/salesforce/cli-locate'
import { CLI_INSTALL_URL } from '@/lib/salesforce/cli-runner'
import { getStorage } from '@/lib/storage'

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
  const banners = selectDashboardBanners({ orgSource, cliInstalled, environmentCount, gitInstalled })

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-6xl flex-col gap-12 px-6 py-12 md:px-10">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">OpenDeploy</h1>
          <p className="text-sm text-muted-foreground">
            Promote changes through environments, one deployment at a time.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <ProjectsLink />
          <SettingsLink />
          <AskAiButton />
        </div>
      </header>
      <DashboardBanners banners={banners} installUrl={CLI_INSTALL_URL} />
      <DeploymentConsole />
    </main>
  )
}
