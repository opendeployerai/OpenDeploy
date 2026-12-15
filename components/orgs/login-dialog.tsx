'use client'

import { useId, useState, type FormEvent } from 'react'
import { ExternalLink, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatTimestamp } from '@/lib/deployment-types'
import { ORG_TYPE_LABELS } from '@/lib/environments/settings-view'
import type { LoginState } from '@/lib/orgs/login'
import {
  LOGIN_TYPE_OPTIONS,
  loginEndTitle,
  loginRequestBody,
  validateLoginForm,
  type LoginFormErrors,
  type LoginFormValues,
  type LoginRequestBody,
} from '@/lib/orgs/screen-view'
import { cn } from '@/lib/utils'
import { SaveEnvironmentForm } from './save-environment-form'
import { Badge, errorMessage, INPUT_CLASS } from './shared'

/** Which part of the login dialog is shown; null means the dialog is closed. */
export type LoginDialogView = 'form' | 'progress' | null

type SucceededState = Extract<LoginState, { state: 'succeeded' }>

const INITIAL_VALUES: LoginFormValues = { loginType: 'production', alias: '', customUrl: '' }

/**
 * The "Connect org" dialog. The form asks for a Login_Type, an Org_Alias, and
 * for Custom domain a URL (R1.2). While the Login_Request waits it shows a
 * Cancel button (R1.7); a success offers "Save as environment" and, for a
 * Dev_Hub, "Use as Dev Hub" (R1.12, R1.13); a failure shows the CLI's message
 * (R1.14).
 */
export function LoginDialog({
  view,
  onViewChange,
  login,
  aliases,
  designatedDevHub,
  onStart,
  onCancel,
  onSaved,
  onUseAsDevHub,
}: {
  view: LoginDialogView
  onViewChange: (view: LoginDialogView) => void
  login: LoginState | undefined
  aliases: readonly string[]
  designatedDevHub: string | null
  /** Sends `POST /api/orgs/login`; throws the API error when it is refused. */
  onStart: (body: LoginRequestBody) => Promise<void>
  onCancel: (id: string) => Promise<void>
  onSaved: () => Promise<void>
  onUseAsDevHub: (username: string) => Promise<void>
}) {
  return (
    <Dialog
      open={view !== null}
      onOpenChange={(open) => {
        if (!open) onViewChange(null)
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Connect org</DialogTitle>
          <DialogDescription>
            Authorize an org for the Salesforce CLI. OpenDeployer runs{' '}
            <code className="font-mono text-xs">sf org login web</code>, which opens the Salesforce login page in your
            browser. You sign in there; OpenDeployer never sees your password or tokens.
          </DialogDescription>
        </DialogHeader>
        {view === 'form' ? (
          <LoginFormContainer
            aliases={aliases}
            onStart={async (body) => {
              await onStart(body)
              onViewChange('progress')
            }}
            onClose={() => onViewChange(null)}
          />
        ) : null}
        {view === 'progress' ? (
          <LoginProgress
            login={login}
            designatedDevHub={designatedDevHub}
            onCancel={onCancel}
            onSaved={onSaved}
            onUseAsDevHub={onUseAsDevHub}
            onRetry={() => onViewChange('form')}
            onClose={() => onViewChange(null)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function LoginFormContainer({
  aliases,
  onStart,
  onClose,
}: {
  aliases: readonly string[]
  onStart: (body: LoginRequestBody) => Promise<void>
  onClose: () => void
}) {
  const [values, setValues] = useState<LoginFormValues>(INITIAL_VALUES)
  const [errors, setErrors] = useState<LoginFormErrors>({})
  const [serverError, setServerError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)

  async function submit() {
    const found = validateLoginForm(values, aliases)
    setErrors(found)
    setServerError(null)
    if (found.alias || found.customUrl) return
    setIsSubmitting(true)
    try {
      await onStart(loginRequestBody(values))
    } catch (caught) {
      setServerError(errorMessage(caught, 'Could not start the login.'))
      setIsSubmitting(false)
    }
  }

  return (
    <LoginForm
      values={values}
      errors={errors}
      serverError={serverError}
      isSubmitting={isSubmitting}
      onChange={(next) => {
        setValues(next)
        setErrors({})
      }}
      onSubmit={submit}
      onClose={onClose}
    />
  )
}

/** The login form's fields, controlled by the caller. */
export function LoginForm({
  values,
  errors,
  serverError,
  isSubmitting,
  onChange,
  onSubmit,
  onClose,
}: {
  values: LoginFormValues
  errors: LoginFormErrors
  serverError: string | null
  isSubmitting: boolean
  onChange: (values: LoginFormValues) => void
  onSubmit: () => void
  onClose: () => void
}) {
  const aliasId = useId()
  const aliasErrorId = useId()
  const urlId = useId()
  const urlErrorId = useId()

  function submit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium">Login type</legend>
        {LOGIN_TYPE_OPTIONS.map((option) => (
          <label key={option.value} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="loginType"
              value={option.value}
              checked={values.loginType === option.value}
              onChange={() => onChange({ ...values, loginType: option.value })}
              className="mt-1"
            />
            <span className="flex flex-col">
              <span>{option.label}</span>
              <span className="font-mono text-xs text-muted-foreground">{option.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {values.loginType === 'custom' ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={urlId} className="text-xs font-medium">
            Custom domain URL
          </label>
          <input
            id={urlId}
            type="url"
            value={values.customUrl}
            placeholder="https://yourdomain.my.salesforce.com"
            aria-invalid={errors.customUrl ? true : undefined}
            aria-describedby={errors.customUrl ? urlErrorId : undefined}
            onChange={(event) => onChange({ ...values, customUrl: event.target.value })}
            className={INPUT_CLASS}
          />
          {errors.customUrl ? (
            <p id={urlErrorId} role="alert" className="text-xs text-destructive">
              {errors.customUrl}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <label htmlFor={aliasId} className="text-xs font-medium">
          Alias
        </label>
        <input
          id={aliasId}
          value={values.alias}
          placeholder="e.g. qa"
          autoComplete="off"
          aria-invalid={errors.alias ? true : undefined}
          aria-describedby={errors.alias ? aliasErrorId : undefined}
          onChange={(event) => onChange({ ...values, alias: event.target.value })}
          className={INPUT_CLASS}
        />
        {errors.alias ? (
          <p id={aliasErrorId} role="alert" className="text-xs text-destructive">
            {errors.alias}
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">The name the Salesforce CLI will use for this org.</p>
        )}
      </div>

      {serverError ? (
        <p role="alert" className="text-sm text-destructive">
          {serverError}
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          <ExternalLink aria-hidden />
          {isSubmitting ? 'Starting…' : 'Log in with browser'}
        </Button>
      </div>
    </form>
  )
}

function LoginProgress({
  login,
  designatedDevHub,
  onCancel,
  onSaved,
  onUseAsDevHub,
  onRetry,
  onClose,
}: {
  login: LoginState | undefined
  designatedDevHub: string | null
  onCancel: (id: string) => Promise<void>
  onSaved: () => Promise<void>
  onUseAsDevHub: (username: string) => Promise<void>
  onRetry: () => void
  onClose: () => void
}) {
  if (!login) return <p className="text-sm text-muted-foreground">Reading the login status…</p>
  switch (login.state) {
    case 'idle':
      return (
        <LoginEnded
          title="No login in progress"
          message="Start a new login to connect an org."
          isError={false}
          onRetry={onRetry}
          onClose={onClose}
        />
      )
    case 'waiting':
      return <LoginWaitingContainer alias={login.alias} startedAt={login.startedAt} onCancel={() => onCancel(login.id)} />
    case 'succeeded':
      return (
        <LoginSucceededContainer
          key={login.id}
          state={login}
          designatedDevHub={designatedDevHub}
          onSaved={onSaved}
          onUseAsDevHub={onUseAsDevHub}
          onDone={onClose}
        />
      )
    default:
      return <LoginEnded title={loginEndTitle(login.state)} message={login.message} onRetry={onRetry} onClose={onClose} />
  }
}

function LoginWaitingContainer({
  alias,
  startedAt,
  onCancel,
}: {
  alias: string
  startedAt: string
  onCancel: () => Promise<void>
}) {
  const [isCanceling, setIsCanceling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <LoginWaiting
      alias={alias}
      startedAt={startedAt}
      isCanceling={isCanceling}
      error={error}
      onCancel={async () => {
        setIsCanceling(true)
        setError(null)
        try {
          await onCancel()
        } catch (caught) {
          setError(errorMessage(caught, 'Could not cancel the login.'))
        } finally {
          setIsCanceling(false)
        }
      }}
    />
  )
}

/** Shown while a Login_Request waits for the browser login (R1.7). */
export function LoginWaiting({
  alias,
  startedAt,
  isCanceling,
  error,
  onCancel,
}: {
  alias: string
  startedAt: string
  isCanceling: boolean
  error: string | null
  onCancel: () => void
}) {
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <div className="flex items-start gap-2">
        <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">
            Waiting for the browser login for <span className="font-mono">{alias}</span>
          </p>
          <p className="text-xs text-muted-foreground">
            Finish logging in on the Salesforce page the CLI opened in your browser. Started{' '}
            <time dateTime={startedAt}>{formatTimestamp(startedAt)}</time>. The login stops after 5 minutes.
          </p>
        </div>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button variant="outline" disabled={isCanceling} onClick={onCancel}>
          {isCanceling ? 'Canceling…' : 'Cancel login'}
        </Button>
      </div>
    </div>
  )
}

function LoginSucceededContainer({
  state,
  designatedDevHub,
  onSaved,
  onUseAsDevHub,
  onDone,
}: {
  state: SucceededState
  designatedDevHub: string | null
  onSaved: () => Promise<void>
  onUseAsDevHub: (username: string) => Promise<void>
  onDone: () => void
}) {
  const [isDesignating, setIsDesignating] = useState(false)
  const [devHubError, setDevHubError] = useState<string | null>(null)
  return (
    <LoginSucceeded
      state={state}
      designatedDevHub={designatedDevHub}
      isDesignating={isDesignating}
      devHubError={devHubError}
      onSaved={onSaved}
      onUseAsDevHub={async () => {
        setIsDesignating(true)
        setDevHubError(null)
        try {
          await onUseAsDevHub(state.org.username)
        } catch (caught) {
          setDevHubError(errorMessage(caught, 'Could not make this org the Dev Hub.'))
        } finally {
          setIsDesignating(false)
        }
      }}
      onDone={onDone}
    />
  )
}

/**
 * The new Authorized_Org with its alias, username, and type, plus "Save as
 * environment" (R1.12) and, for a Dev_Hub, "Use as Dev Hub" (R1.13).
 */
export function LoginSucceeded({
  state,
  designatedDevHub,
  isDesignating,
  devHubError,
  onSaved,
  onUseAsDevHub,
  onDone,
}: {
  state: SucceededState
  designatedDevHub: string | null
  isDesignating: boolean
  devHubError: string | null
  onSaved: () => Promise<void>
  onUseAsDevHub: () => void
  onDone: () => void
}) {
  const { org } = state
  const isDesignated = designatedDevHub === org.username
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 rounded-lg border p-3">
        <p className="text-sm font-medium">Org authorized for the Salesforce CLI</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
          <dt className="text-muted-foreground">Alias</dt>
          <dd className="truncate font-mono">{org.alias ?? '—'}</dd>
          <dt className="text-muted-foreground">Username</dt>
          <dd className="truncate font-mono">{org.username}</dd>
          <dt className="text-muted-foreground">Type</dt>
          <dd className="flex items-center gap-2">
            {ORG_TYPE_LABELS[org.orgType]}
            {state.isDevHub ? <Badge tone="primary">Dev Hub</Badge> : null}
          </dd>
        </dl>
      </div>

      {state.usernameMismatch ? (
        <p role="alert" className="text-sm text-destructive">
          A different org was authorized. The environment for {state.usernameMismatch.expected} stays unavailable.
        </p>
      ) : null}

      <SaveEnvironmentForm
        username={org.username}
        defaultLabel={org.alias ?? ''}
        savedLabel={org.environment?.label ?? null}
        onSaved={onSaved}
      />

      {state.isDevHub ? (
        <div className="flex flex-col gap-1.5">
          {isDesignated ? (
            <p className="text-sm">This org is your Dev Hub.</p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                This org is a Dev Hub. Make it the Dev Hub OpenDeployer uses to create scratch orgs?
              </p>
              <Button variant="outline" className="w-fit" disabled={isDesignating} onClick={onUseAsDevHub}>
                {isDesignating ? 'Saving…' : 'Use as Dev Hub'}
              </Button>
            </>
          )}
          {devHubError ? (
            <p role="alert" className="text-xs text-destructive">
              {devHubError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex justify-end">
        <Button onClick={onDone}>Done</Button>
      </div>
    </div>
  )
}

/** A Login_Request that ended without success, with the CLI's message (R1.14). */
export function LoginEnded({
  title,
  message,
  isError = true,
  onRetry,
  onClose,
}: {
  title: string
  message: string
  isError?: boolean
  onRetry: () => void
  onClose: () => void
}) {
  return (
    <div className="flex flex-col gap-3">
      <div
        role={isError ? 'alert' : undefined}
        className={cn('flex flex-col gap-1 rounded-lg border p-3 text-sm', isError && 'border-destructive/40 bg-destructive/5')}
      >
        <p className={cn('font-medium', isError && 'text-destructive')}>{title}</p>
        <p>{message}</p>
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button onClick={onRetry}>Try again</Button>
      </div>
    </div>
  )
}
