import Link from 'next/link'
import { redirect } from 'next/navigation'
import { connection } from 'next/server'
import { getPublicConfig } from '@/lib/config'

// The assistant now opens as a side panel. Old links land on the dashboard with it open.
// When no AI provider is configured there is no panel, so explain how to turn it on (Req 12.1).
export default async function AssistantPage() {
  await connection()
  if (getPublicConfig().assistantEnabled) redirect('/dashboard?ask=1')

  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-3 px-6">
      <h1 className="text-lg font-semibold">The assistant is not configured</h1>
      <p className="text-sm text-muted-foreground">
        Set <code>OPENDEPLOY_AI_PROVIDER</code> and <code>OPENDEPLOY_AI_MODEL</code> in your environment, then
        restart OpenDeployer to use Ask AI.
      </p>
      <Link href="/dashboard" className="text-sm underline underline-offset-4">
        Back to the dashboard
      </Link>
    </main>
  )
}
