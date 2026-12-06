'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { readErrorMessage } from '@/lib/fetch-json'

type AuthMode = 'login' | 'signup'

const AUTH_COPY = {
  login: {
    title: 'Sign in',
    submit: 'Sign in',
    switchPrompt: 'New to OpenDeploy?',
    switchLabel: 'Create an account',
    switchHref: '/signup',
  },
  signup: {
    title: 'Create your account',
    submit: 'Create account',
    switchPrompt: 'Already have an account?',
    switchLabel: 'Sign in',
    switchHref: '/login',
  },
} as const

const INPUT_CLASS =
  'h-10 rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring'

type AuthFormProps = {
  mode: AuthMode
}

export function AuthForm({ mode }: AuthFormProps) {
  const router = useRouter()
  const copy = AUTH_COPY[mode]
  const [error, setError] = useState<string | null>(null)
  const [confirmationSent, setConfirmationSent] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)

    setIsSubmitting(true)
    setError(null)
    try {
      const response = await fetch(`/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.get('name'),
          email: form.get('email'),
          password: form.get('password'),
        }),
      })

      if (!response.ok) {
        setError(await readErrorMessage(response, 'Something went wrong. Try again.'))
        return
      }

      const result = (await response.json()) as { confirmationRequired?: boolean }
      if (mode === 'signup' && result.confirmationRequired) {
        setConfirmationSent(true)
        return
      }

      router.push('/dashboard')
      router.refresh()
    } catch {
      setError('Could not reach the server. Try again.')
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="flex w-full max-w-sm flex-col gap-8">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight text-balance">{copy.title}</h1>
        <p className="text-sm text-muted-foreground">
          {mode === 'signup'
            ? 'Create a secure account to keep your deployment conversations private.'
            : 'Use the email and password you signed up with.'}
        </p>
      </div>

      {confirmationSent ? (
        <div role="status" className="flex flex-col gap-3 rounded-xl border border-border bg-muted/50 p-5">
          <p className="font-medium">Check your inbox</p>
          <p className="text-sm leading-relaxed text-muted-foreground">If you can create an account with this address, a confirmation link is on its way. Use it to finish signing in.</p>
          <Link href="/login" className="text-sm font-medium text-foreground underline-offset-4 hover:underline">Back to sign in</Link>
        </div>
      ) : (
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {mode === 'signup' ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="name" className="text-sm font-medium">
              Name
            </label>
            <input
              id="name"
              name="name"
              type="text"
              autoComplete="name"
              required
              maxLength={80}
              className={INPUT_CLASS}
            />
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="email" className="text-sm font-medium">
            Email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            className={INPUT_CLASS}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="password" className="text-sm font-medium">
            Password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
            required
            minLength={mode === 'signup' ? 8 : undefined}
            maxLength={128}
            className={INPUT_CLASS}
          />
          {mode === 'signup' ? (
            <p className="text-xs text-muted-foreground">At least 8 characters.</p>
          ) : null}
        </div>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <Button type="submit" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? 'Please wait…' : copy.submit}
        </Button>
      </form>
      )}

      {!confirmationSent ? <p className="text-sm text-muted-foreground">
        {copy.switchPrompt}{' '}
        <Link href={copy.switchHref} className="font-medium text-foreground underline-offset-4 hover:underline">
          {copy.switchLabel}
        </Link>
      </p> : null}
    </div>
  )
}
