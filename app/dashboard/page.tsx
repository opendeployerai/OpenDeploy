import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { DeploymentAssistant } from '@/components/deployment-assistant'
import { DeploymentConsole } from '@/components/deployment-console'
import { SignOutButton } from '@/components/sign-out-button'
import { getUserForSession, SESSION_COOKIE } from '@/lib/auth'

export default async function DashboardPage() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value
  const user = token ? getUserForSession(token) : null
  if (!user) {
    redirect('/login')
  }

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
          <span className="text-sm text-muted-foreground">{user.name}</span>
          <SignOutButton />
        </div>
      </header>
      <DeploymentConsole />
      <DeploymentAssistant />
    </main>
  )
}
