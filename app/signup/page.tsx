import type { Metadata } from 'next'
import Link from 'next/link'
import { AuthForm } from '@/components/auth-form'

export const metadata: Metadata = {
  title: 'Create account · OpenDeploy',
}

export default function SignupPage() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col gap-12 px-6 py-8 md:px-10">
      <Link href="/" className="w-fit text-sm font-semibold tracking-tight">
        OpenDeploy
      </Link>
      <div className="flex flex-1 items-center justify-center">
        <AuthForm mode="signup" />
      </div>
    </main>
  )
}
