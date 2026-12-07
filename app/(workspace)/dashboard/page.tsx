import { redirect } from 'next/navigation'
import { AskAiButton } from '@/components/assistant-panel'
import { DeploymentConsole } from '@/components/deployment-console'
import { SignOutButton } from '@/components/sign-out-button'
import { createClient } from '@/lib/supabase/server'

export default async function DashboardPage() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const name =
    (typeof user.user_metadata?.display_name === 'string' && user.user_metadata.display_name) ||
    user.email ||
    'OpenDeploy user'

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
          <span className="text-sm text-muted-foreground">{name}</span>
          <AskAiButton />
          <SignOutButton />
        </div>
      </header>
      <DeploymentConsole />
    </main>
  )
}
