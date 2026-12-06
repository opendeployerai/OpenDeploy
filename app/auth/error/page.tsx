import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = {
  title: 'Email link unavailable · OpenDeploy',
  robots: { index: false, follow: false },
}

export default function AuthErrorPage() {
  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <section className="flex w-full max-w-md flex-col gap-5 rounded-2xl border border-border bg-card p-8">
        <div className="flex flex-col gap-2">
          <p className="text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground">OpenDeploy</p>
          <h1 className="text-2xl font-semibold tracking-tight">This email link can&apos;t be used</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">It may have expired or already been used. Sign in, or request a new confirmation link by creating your account again.</p>
        </div>
        <Link href="/login" className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90">Back to sign in</Link>
      </section>
    </main>
  )
}
