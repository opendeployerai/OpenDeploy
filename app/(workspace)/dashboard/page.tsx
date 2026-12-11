import Link from 'next/link'
import { connection } from 'next/server'

import { DashboardBanners } from '@/components/dashboard-banners'
import { NewDeploymentDialog } from '@/components/new-deployment-dialog'
import { RecentDeployments } from '@/components/recent-deployments'
import { listApprovals } from '@/lib/api/approvals'
import { getConfig } from '@/lib/config'
import { selectDashboardBanners } from '@/lib/dashboard-banners'
import { getGitLocation } from '@/lib/git/locate'
import { getSfLocation } from '@/lib/salesforce/cli-locate'
import { CLI_INSTALL_URL } from '@/lib/salesforce/cli-runner'
import { getStorage } from '@/lib/storage'
import { getMcpServices } from '@/mcp/services'

/** A count that fails to load shows as a dash instead of blocking the dashboard. */
async function countOrNull(load: () => Promise<number>): Promise<number | null> {
  try {
    return await load()
  } catch {
    return null
  }
}

function StatCard({ label, value, href }: { label: string; value: number | null; href: string }) {
  return (
    <Link
      href={href}
      className="flex flex-col gap-1 rounded-xl border bg-card px-4 py-3 shadow-xs transition-colors hover:border-primary/30 hover:bg-accent/40"
    >
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold tabular-nums">{value ?? '–'}</span>
    </Link>
  )
}

export default async function DashboardPage() {
  // Saved Environments change at runtime, so render on every request.
  await connection()

  const storage = getStorage()
  const { orgSource } = getConfig()
  // getSfLocation only looks up the executable path (cached); it never starts the CLI.
  const cliInstalled = orgSource === 'cli' ? getSfLocation() !== null : true
  const environmentCount = (await storage.environments.list()).filter(
    (env) => env.mode === orgSource && env.removedAt === null,
  ).length
  const gitInstalled = orgSource === 'sample' ? getGitLocation() !== null : true
  // Pending Approval_Requests of this mode (R25.1). A failure here never blocks the dashboard.
  const pendingApprovals = await (async () =>
    (await listApprovals(storage, getMcpServices().approvals, orgSource, ['pending'])).length)().catch(() => 0)
  const [deploymentCount, projectCount] = await Promise.all([
    countOrNull(async () => (await storage.deployments.list({ mode: orgSource })).length),
    countOrNull(async () => (await storage.projects.list({ mode: orgSource })).length),
  ])
  const banners = selectDashboardBanners({ orgSource, cliInstalled, environmentCount, gitInstalled, pendingApprovals })

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col gap-6 px-6 py-8 md:px-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight">Dashboard</h1>
        <NewDeploymentDialog />
      </header>
      <DashboardBanners banners={banners} installUrl={CLI_INSTALL_URL} pendingApprovals={pendingApprovals} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Connected orgs" value={environmentCount} href="/settings/environments" />
        <StatCard label="Deployments" value={deploymentCount} href="/deployments" />
        <StatCard label="Pending approvals" value={pendingApprovals} href="/approvals" />
        <StatCard label="Projects" value={projectCount} href="/projects" />
      </div>
      <RecentDeployments />
    </main>
  )
}
