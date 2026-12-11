import { DeploymentConsole } from '@/components/deployment-console'

/** Every deployment, with the pipeline board, filters and New deployment. */
export default function DeploymentsPage() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col gap-6 px-6 py-8 md:px-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Deployments</h1>
        <p className="text-sm text-muted-foreground">Promote changes through environments, one deployment at a time.</p>
      </header>
      <DeploymentConsole />
    </main>
  )
}
